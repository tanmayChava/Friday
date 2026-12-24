const fs = require('fs');
const path = require('path');

const targetFiles = [
  'node_modules/@ai-sdk/google/dist/index.js',
  'node_modules/@ai-sdk/google/dist/index.mjs',
  'node_modules/@ai-sdk/google/internal/dist/index.js',
  'node_modules/@ai-sdk/google/internal/dist/index.mjs',
];

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_SIZE = 500;

let filesFound = 0;
let schemaOkCount = 0;
let getterOkCount = 0;
let caseOkCount = 0;

const boundedCacheSetter = `      const __sigNow = Date.now();
      if (!globalThis.__googleThoughtSignatures) globalThis.__googleThoughtSignatures = new Map();
      const __sigMap = globalThis.__googleThoughtSignatures;
      for (const [__k, __v] of __sigMap) {
        const __ts = typeof __v === "object" && __v ? __v.ts : 0;
        if (!__ts || __sigNow - __ts > ${CACHE_TTL_MS}) __sigMap.delete(__k);
      }
      __sigMap.set(id, { sig, ts: __sigNow });
      if (__sigMap.size > ${CACHE_MAX_SIZE}) {
        const __oldest = __sigMap.keys().next().value;
        if (__oldest !== undefined) __sigMap.delete(__oldest);
      }`;

for (const relPath of targetFiles) {
  const fullPath = path.resolve(process.cwd(), relPath);
  if (!fs.existsSync(fullPath)) continue;
  filesFound += 1;

  let content = fs.readFileSync(fullPath, 'utf8');
  let changed = false;

  // 1. In contentSchema, allow thoughtSignature and thought_signature on the functionCall part schema
  const schemaRegex = /(functionCall:\s*([\w$.]+)\.object\(\{\s*name:\s*[\w$.]+\.string\(\),\s*args:\s*[\w$.]+\.unknown\(\)\s*\}\))/;
  const alreadyPatchedSchema = /functionCall:\s*[\w$.]+\.object\(\{[\s\S]{0,120}\}\),\s*thoughtSignature:/;
  if (alreadyPatchedSchema.test(content)) {
    schemaOkCount += 1;
  } else if (schemaRegex.test(content)) {
    const match = content.match(schemaRegex);
    const zVar = match[2];
    content = content.replace(
      schemaRegex,
      `$1,\n        thoughtSignature: ${zVar}.string().nullish(),\n        thought_signature: ${zVar}.string().nullish()`
    );
    changed = true;
    schemaOkCount += 1;
  } else {
    console.warn(`[patch-ai-sdk] Warning: contentSchema pattern not found in ${relPath}`);
  }

  // 2. In getToolCallsFromParts: cache real signatures with TTL + max-size bound
  const alreadyBoundedSetter = /__sigMap\.size > \d+/;
  const oldUnboundedSetter = /\s*if \(!globalThis\.__googleThoughtSignatures\) globalThis\.__googleThoughtSignatures = new Map\(\);\s*globalThis\.__googleThoughtSignatures\.set\(id, sig\);/;
  const getToolCallsRegex = /return functionCallParts == null \|\| functionCallParts\.length === 0 \? void 0 : functionCallParts\.map\(\(part\) => (?:\(\{[\s\S]*?\}\)\);|\{[\s\S]*?\}\);)/;
  const isAltId = content.includes('generateId2()');
  const genIdCall = isAltId ? 'generateId2()' : 'generateId()';

  if (alreadyBoundedSetter.test(content)) {
    getterOkCount += 1;
  } else if (oldUnboundedSetter.test(content)) {
    content = content.replace(oldUnboundedSetter, `\n${boundedCacheSetter}`);
    changed = true;
    getterOkCount += 1;
  } else if (getToolCallsRegex.test(content)) {
    const toolCallsMatch = content.match(getToolCallsRegex);
    const idCallMatch = toolCallsMatch && toolCallsMatch[0].match(/toolCallId:\s*([\w$]+\(\))/);
    const resolvedGenIdCall = idCallMatch ? idCallMatch[1] : genIdCall;
    content = content.replace(
      getToolCallsRegex,
      () => `return functionCallParts == null || functionCallParts.length === 0 ? void 0 : functionCallParts.map((part) => {
    const id = ${resolvedGenIdCall};
    const sig = part.thoughtSignature || part.thought_signature;
    if (sig) {
${boundedCacheSetter}
    }
    return {
      toolCallType: "function",
      toolCallId: id,
      toolName: part.functionCall.name,
      args: JSON.stringify(part.functionCall.args),
      providerMetadata: {
        google: {
          thoughtSignature: sig
        }
      }
    };
  });`
    );
    changed = true;
    getterOkCount += 1;
  } else {
    console.warn(`[patch-ai-sdk] Warning: getToolCallsFromParts pattern not found in ${relPath}`);
  }

  // 3. In case "tool-call": retrieve cached signature (supporting both { sig, ts } and legacy string entries)
  const alreadyBoundedGetter = /__cachedEntry && typeof __cachedEntry === "object"/;
  const oldGetterRegex = /const cachedSig = globalThis\.__googleThoughtSignatures && globalThis\.__googleThoughtSignatures\.get\(part\.toolCallId\);/;
  const toolCallCaseRegex = /case\s+"tool-call":\s*\{[\s\S]*?return\s*\{[\s\S]*?functionCall:\s*\{[\s\S]*?name:\s*part\.toolName,[\s\S]*?args:\s*part\.args[\s\S]*?\}[\s\S]*?\};?\s*\}/;

  if (alreadyBoundedGetter.test(content)) {
    caseOkCount += 1;
  } else if (oldGetterRegex.test(content)) {
    content = content.replace(
      oldGetterRegex,
      `const __cachedEntry = globalThis.__googleThoughtSignatures && globalThis.__googleThoughtSignatures.get(part.toolCallId);
                const cachedSig = __cachedEntry && typeof __cachedEntry === "object" ? __cachedEntry.sig : __cachedEntry;`
    );
    changed = true;
    caseOkCount += 1;
  } else if (toolCallCaseRegex.test(content)) {
    content = content.replace(
      toolCallCaseRegex,
      `case "tool-call": {
                const __cachedEntry = globalThis.__googleThoughtSignatures && globalThis.__googleThoughtSignatures.get(part.toolCallId);
                const cachedSig = __cachedEntry && typeof __cachedEntry === "object" ? __cachedEntry.sig : __cachedEntry;
                if (globalThis.__googleThoughtSignatures) {
                  globalThis.__googleThoughtSignatures.delete(part.toolCallId);
                }
                const thoughtSig = cachedSig || (part.providerMetadata && part.providerMetadata.google && part.providerMetadata.google.thoughtSignature) || "skip_thought_signature_validator";
                return {
                  functionCall: {
                    name: part.toolName,
                    args: part.args
                  },
                  thoughtSignature: thoughtSig
                };
              }`
    );
    changed = true;
    caseOkCount += 1;
  } else {
    console.warn(`[patch-ai-sdk] Warning: tool-call case pattern not found in ${relPath}`);
  }

  if (changed) {
    fs.writeFileSync(fullPath, content, 'utf8');
  }
}

if (filesFound > 0 && (schemaOkCount === 0 || getterOkCount === 0 || caseOkCount === 0)) {
  console.error(
    `[patch-ai-sdk] Failed to verify patches (files=${filesFound}, schema=${schemaOkCount}, getter=${getterOkCount}, case=${caseOkCount}). Check @ai-sdk/google version compatibility.`
  );
  process.exit(1);
}

console.log(`Patch complete (files=${filesFound}, schema=${schemaOkCount}, getter=${getterOkCount}, case=${caseOkCount}).`);
