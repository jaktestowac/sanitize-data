export type SanitizerMode = "mask" | "redact" | "random" | "preserve";

export interface SanitizerRules {
  [key: string]: SanitizerMode;
}

export interface SanitizeOptions {
  /**
   * A map of keys to sanitization modes.
   * Keys can be dot-paths, shallow keys, or glob patterns.
   *
   * Examples:
   *   { email: "redact" } // redact any "email" key at any level (see keyMatchAnyLevel)
   *   { "user.email": "mask" } // mask only user.email
   *   { "user.*": "mask" } // mask all direct children of user
   *   { "user.**": "redact" } // redact all nested keys under user
   */
  rules?: { [key: string]: SanitizerMode };

  /**
   * Optional fallback mode if no rule matches a key.
   * @default "preserve"
   *
   * Example:
   *   { defaultMode: "mask" }
   */
  defaultMode?: SanitizerMode;

  /**
   * Optional string to use for redacted values.
   * @default "[REDACTED]"
   *
   * Example:
   *   { redactString: "<REMOVED>" }
   */
  redactString?: string;

  /**
   * Optional string to use for random values.
   * Used for objects/arrays or unknown types.
   * @default "[random]"
   *
   * Example:
   *   { randomString: "<RANDOM>" }
   */
  randomString?: string;

  /**
   * Optional custom random value generators per type.
   * Keys: "number" | "string" | "boolean" | "array" | "object"
   *
   * Example:
   *   {
   *     randomGenerators: {
   *       number: () => 42,
   *       string: () => "RANDOM",
   *       array: arr => arr.map(() => "X")
   *     }
   *   }
   */
  randomGenerators?: Partial<{
    number: () => unknown;
    string: () => unknown;
    boolean: () => unknown;
    array: (arr: any[]) => unknown;
    object: (obj: object) => unknown;
  }>;

  /**
   * Optional custom random value generators for specific fields (by path or key).
   * Keys: field name or dot-path, value: function (value, path) => unknown
   *
   * Example:
   *   {
   *     randomFieldGenerators: {
   *       name: () => "RANDOM_NAME",
   *       "user.surname": () => "RANDOM_SURNAME"
   *     }
   *   }
   */
  randomFieldGenerators?: Record<string, (value: unknown, path: string) => unknown>;

  /**
   * If true, randomFieldGenerators keys are matched case-insensitively (default: false)
   *
   * Example:
   *   { randomFieldGeneratorsCaseInsensitive: true }
   */
  randomFieldGeneratorsCaseInsensitive?: boolean;

  /**
   * If true, rules with a plain key (e.g. "email") match at any level (default: true).
   * If false, such rules only match top-level keys.
   *
   * Example:
   *   { keyMatchAnyLevel: false }
   */
  keyMatchAnyLevel?: boolean;
}

function parsePath(path: string): string[] {
  // Parse dot notation and bracket notation
  const parts: string[] = [];
  let currentPart = "";
  let inBrackets = false;

  for (let i = 0; i < path.length; i++) {
    const char = path[i];

    if (char === "." && !inBrackets) {
      if (currentPart) {
        parts.push(currentPart);
        currentPart = "";
      }
    } else if (char === "[" && !inBrackets) {
      if (currentPart) {
        parts.push(currentPart);
        currentPart = "";
      }
      inBrackets = true;
    } else if (char === "]" && inBrackets) {
      parts.push(currentPart);
      currentPart = "";
      inBrackets = false;
    } else {
      currentPart += char;
    }
  }

  if (currentPart) {
    parts.push(currentPart);
  }
  return parts;
}

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

// Assigns like `target[key] = value`, but keeps "__proto__" an own data property
// instead of replacing the prototype of `target`.
function setProp(target: any, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

// Built-in objects whose data lives in internal slots, not in own enumerable keys.
// Walking them key by key would turn them into empty or index-keyed plain objects.
function isOpaqueObject(value: object): boolean {
  return value instanceof Date || value instanceof RegExp || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function cloneOpaqueObject(value: object): object {
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value instanceof DataView) {
    return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  // Typed arrays (and Buffer): %TypedArray%.prototype.slice copies and keeps the subclass.
  return Uint8Array.prototype.slice.call(value as Uint8Array);
}

// Helper function to determine if a path matches a pattern with wildcards
function isWildcardMatch(pathParts: string[], patternParts: string[], alwyasFullPath: string[]): boolean {
  let i = 0,
    j = 0;

  while (i < pathParts.length && j < patternParts.length) {
    if (patternParts[j] === "**") {
      // '**' matches any number of segments, including zero
      if (j === patternParts.length - 1) return true; // '**' at the end matches everything
      while (i < pathParts.length) {
        if (isWildcardMatch(pathParts.slice(i), patternParts.slice(j + 1), alwyasFullPath)) return true;
        i++;
      }
      return false;
    } else if (patternParts[j] === "*") {
      // '*' matches exactly one segment
      i++;
      j++;
    } else if (patternParts[j] === pathParts[i]) {
      i++;
      j++;
    } else {
      return false;
    }
  }

  // Handle special case for "*.key" pattern
  if (patternParts.length === 2 && patternParts[0] === "*") {
    // For root-level fields (path length = 1), return true to apply the rule
    if (pathParts.length === 1 && alwyasFullPath.length === 1 && pathParts[0] === patternParts[1]) {
      return true;
    }

    return false;
  }

  // Check if both path and pattern are fully matched
  return i === pathParts.length && j === patternParts.length;
}

function findMostSpecificRule(
  parsedPath: string[],
  rules: { [key: string]: SanitizerMode },
  keyMatchAnyLevel: boolean = true,
): SanitizerMode | undefined {
  let bestMatch: { specificity: number; mode: SanitizerMode } | undefined;

  for (const ruleKey of Object.keys(rules)) {
    const ruleParts = parsePath(ruleKey);

    // Treat single field names (e.g., "key") as "**.key", unless keyMatchAnyLevel is false
    const normalizedRuleParts = keyMatchAnyLevel && ruleParts.length === 1 ? ["**", ...ruleParts] : ruleParts;

    if (isWildcardMatch(parsedPath, normalizedRuleParts, parsedPath)) {
      const specificity = calculateSpecificity(normalizedRuleParts);
      if (!bestMatch || specificity > bestMatch.specificity) {
        bestMatch = { specificity, mode: rules[ruleKey] };
      }
    }
  }

  return bestMatch?.mode;
}

// Helper function to calculate specificity of a rule
function calculateSpecificity(patternParts: string[]): number {
  return patternParts.reduce((score, part) => {
    if (part === "**") return score + 1; // Least specific
    if (part === "*") return score + 10; // More specific
    return score + 100; // Most specific
  }, 0);
}

export function sanitize(input: any, options: SanitizeOptions = {}): any {
  const {
    rules = {},
    defaultMode = "preserve",
    redactString = "[REDACTED]",
    randomString = "[random]",
    randomGenerators = {},
    randomFieldGenerators = {},
    randomFieldGeneratorsCaseInsensitive = false,
    keyMatchAnyLevel = true,
  } = options;

  // Prepare lowercased keys for case-insensitive matching if needed
  let randomFieldGeneratorsLower: Record<string, (value: unknown, path: string) => unknown> | undefined;
  if (randomFieldGeneratorsCaseInsensitive) {
    randomFieldGeneratorsLower = Object.create(null) as Record<string, (value: unknown, path: string) => unknown>;
    for (const k of Object.keys(randomFieldGenerators)) {
      randomFieldGeneratorsLower[k.toLowerCase()] = randomFieldGenerators[k];
    }
  }

  // We DO NOT normalize randomGenerators into randomFieldGenerators for proper precedence
  // Objects currently being walked (the ancestors of the current node), to detect circular references.
  // Entries are removed once an object is done, so an object shared by two paths is sanitized per path.
  const inProgress = new WeakMap<object, any>();

  // Helper function to find a matching randomFieldGenerator
  function findMatchingRandomFieldGenerator(
    path: string,
    parsedPath: string[],
  ): ((value: unknown, path: string) => unknown) | undefined {
    // Exact match first (own keys only: "constructor", "toString", ... must not hit Object.prototype)
    if (hasOwn(randomFieldGenerators, path) && randomFieldGenerators[path]) {
      return randomFieldGenerators[path];
    }

    // Case-insensitive exact match
    if (randomFieldGeneratorsLower) {
      const lowerPath = path.toLowerCase();
      if (randomFieldGeneratorsLower[lowerPath]) {
        return randomFieldGeneratorsLower[lowerPath];
      }
    }

    // Find the most specific matching generator
    let bestMatch:
      | {
          specificity: number;
          generator: (value: unknown, path: string) => unknown;
        }
      | undefined;

    // Helper function to check and update the best match
    const checkAndUpdateBestMatch = (
      genKey: string,
      generator: (value: unknown, path: string) => unknown,
      isCaseInsensitive: boolean,
    ) => {
      const genKeyParsed = parsePath(genKey);
      const normalizedGenKeyParsed =
        keyMatchAnyLevel && genKeyParsed.length === 1 ? ["**", ...genKeyParsed] : genKeyParsed;

      // For case-insensitive matching, we need to compare parts case-insensitively
      const match = isCaseInsensitive
        ? isWildcardMatchCaseInsensitive(parsedPath, normalizedGenKeyParsed, parsedPath)
        : isWildcardMatch(parsedPath, normalizedGenKeyParsed, parsedPath);

      if (match) {
        const specificity = calculateSpecificity(normalizedGenKeyParsed);
        if (!bestMatch || specificity > bestMatch.specificity) {
          bestMatch = { specificity, generator };
        }
      }
    };

    // Check case-sensitive matches
    for (const genKey of Object.keys(randomFieldGenerators)) {
      checkAndUpdateBestMatch(genKey, randomFieldGenerators[genKey], false);
    }

    // Check case-insensitive matches if enabled
    if (randomFieldGeneratorsCaseInsensitive) {
      for (const genKey of Object.keys(randomFieldGenerators)) {
        checkAndUpdateBestMatch(genKey, randomFieldGenerators[genKey], true);
      }
    }

    return bestMatch?.generator;
  }

  // Helper function for case-insensitive wildcard matching
  function isWildcardMatchCaseInsensitive(
    pathParts: string[],
    patternParts: string[],
    alwaysFullPath: string[],
  ): boolean {
    // Convert all parts to lowercase for comparison
    const lowerPathParts = pathParts.map((part) => part.toLowerCase());
    const lowerPatternParts = patternParts.map((part) => (part === "*" || part === "**" ? part : part.toLowerCase()));
    const lowerFullPath = alwaysFullPath.map((part) => part.toLowerCase());

    return isWildcardMatch(lowerPathParts, lowerPatternParts, lowerFullPath);
  }

  // `arrayMode` is the mode that matched the array itself; its elements fall back to it
  // (instead of defaultMode) when no rule matches them directly.
  const walk = (obj: any, path: string[] = [], arrayMode?: SanitizerMode): any => {
    if (obj === null || typeof obj !== "object") return obj;

    // Date, RegExp, Buffer, typed arrays: copy instead of walking their (missing) keys
    if (isOpaqueObject(obj)) return cloneOpaqueObject(obj);

    // Handle circular references
    if (inProgress.has(obj)) {
      return inProgress.get(obj);
    }

    // Check if this object is an array and has a direct rule for the path
    const currentPath = path.join(".");
    const isArrayWithDirectRule = Array.isArray(obj) && hasOwn(rules, currentPath) && rules[currentPath] === "random";

    // If this array itself has a random rule (not just its elements),
    // apply randomization to the entire array
    if (isArrayWithDirectRule) {
      return randomValue(obj, randomString, randomGenerators);
    }

    const isArray = Array.isArray(obj);
    const result: any = isArray ? [] : {};

    // Register before recursing so circular references resolve to this result
    inProgress.set(obj, result);

    for (const key of Object.keys(obj)) {
      const fullPath = [...path, key].join(".");
      const parsedPath = parsePath(fullPath);

      // Find the most specific rule for this path
      let mode: SanitizerMode | undefined = findMostSpecificRule(parsedPath, rules, keyMatchAnyLevel);
      if (!mode) mode = (isArray && arrayMode) || defaultMode;
      const value = obj[key];

      // Find matching field generator
      const fieldGen = findMatchingRandomFieldGenerator(fullPath, parsedPath);

      // Apply the field generator if found, regardless of mode
      if (fieldGen) {
        setProp(result, key, fieldGen(value, fullPath));
        continue; // Skip to next field
      }

      const isObject = value !== null && typeof value === "object";
      const isOpaque = isObject && isOpaqueObject(value);

      // Process according to mode if no field generator matched
      switch (mode) {
        case "mask":
          // Only mask primitives (and opaque values like Date), not objects/arrays
          if (isObject && !isOpaque) {
            // For mask, do not mask objects, just recurse
            setProp(result, key, walk(value, [...path, key], mode));
          } else {
            setProp(result, key, maskValue(value));
          }
          break;
        case "redact":
          // Redact everything, including objects
          setProp(result, key, redactString);
          break;
        case "random": {
          if (isOpaque) {
            setProp(result, key, randomValue(value, randomString, randomGenerators));
          } else if (isObject) {
            // If a random object generator is provided, use it
            if (randomGenerators.object && !Array.isArray(value)) {
              // If randomFieldGenerators are present, apply them to each property
              if (Object.keys(randomFieldGenerators).length > 0) {
                // Recurse into children and apply randomFieldGenerators to nested fields
                setProp(result, key, walk(value, [...path, key], mode));
              } else {
                setProp(result, key, randomGenerators.object(value));
              }
            }
            // If a random array generator is provided, use it
            else if (randomGenerators.array && Array.isArray(value)) {
              setProp(result, key, randomGenerators.array(value));
            }
            // Otherwise, recurse into the object/array
            else {
              setProp(result, key, walk(value, [...path, key], mode));
            }
          } else {
            // Apply type-based generators (test expects these to have precedence)
            setProp(result, key, randomValue(value, randomString, randomGenerators));
          }
          break;
        }
        case "preserve":
        default:
          setProp(result, key, isObject ? walk(value, [...path, key], mode) : value);
      }
    }

    inProgress.delete(obj);
    return result;
  };

  return walk(input);
}

// 🕶 Masking = fixed symbol replacement
function maskValue(value: unknown): string {
  const str = String(value);
  return "*".repeat(Math.min(8, str.length));
}

// 🎲 Simple random replacement per primitive type
function randomValue(
  value: unknown,
  randomString = "[random]",
  randomGenerators: SanitizeOptions["randomGenerators"] = {},
): unknown {
  if (typeof value === "number" && randomGenerators.number) return randomGenerators.number();
  if (typeof value === "string" && randomGenerators.string) return randomGenerators.string();
  if (typeof value === "boolean" && randomGenerators.boolean) return randomGenerators.boolean();
  if (Array.isArray(value) && randomGenerators.array) return randomGenerators.array(value);
  if (typeof value === "object" && value !== null && randomGenerators.object) return randomGenerators.object(value);

  if (typeof value === "number") return Math.floor(Math.random() * 10000);
  if (typeof value === "string") return Math.random().toString(36).slice(2, 10);
  if (typeof value === "boolean") return Math.random() > 0.5;

  if (Array.isArray(value)) {
    return value.map((item) => {
      // Randomize each element individually rather than using the first element's type
      if (typeof item === "number") return Math.floor(Math.random() * 10000);
      if (typeof item === "string") return Math.random().toString(36).slice(2, 10);
      if (typeof item === "boolean") return Math.random() > 0.5;
      if (item === null || item === undefined) return randomString;
      if (typeof item === "object") return randomString; // For objects inside arrays, use randomString
      return randomString;
    });
  }

  return randomString;
}
