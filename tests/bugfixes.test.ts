import { test, expect, describe } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { sanitize, SanitizerRules } from "../src/index";

describe("bug: keys inherited from Object.prototype are treated as field generators", () => {
  test("a key named hasOwnProperty does not crash", () => {
    const input = { hasOwnProperty: 1, name: "x" };
    expect(() => sanitize(input, {})).not.toThrow();
    expect(sanitize(input, {})).toEqual({ hasOwnProperty: 1, name: "x" });
  });

  test("keys named constructor / toString / valueOf are preserved as-is", () => {
    const input = { constructor: "c", toString: "t", valueOf: "v" };
    const result = sanitize(input, { rules: {} });
    expect(result.constructor).toBe("c");
    expect(result.toString).toBe("t");
    expect(result.valueOf).toBe("v");
  });

  test("case-insensitive generators also ignore prototype keys", () => {
    const input = { constructor: "c", Name: "n" };
    const result = sanitize(input, {
      randomFieldGenerators: { name: () => "GEN" },
      randomFieldGeneratorsCaseInsensitive: true,
    });
    expect(result).toEqual({ constructor: "c", Name: "GEN" });
  });

  test("rules still apply to such keys", () => {
    const result = sanitize({ constructor: "secret" }, { rules: { constructor: "redact" } });
    expect(result.constructor).toBe("[REDACTED]");
  });
});

describe("bug: __proto__ key in input replaces the result's prototype", () => {
  test("__proto__ stays an own key and does not become the prototype", () => {
    const input = JSON.parse('{"__proto__": {"isAdmin": true}, "a": 1}');
    const result = sanitize(input, { rules: {} });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result.isAdmin).toBeUndefined();
    expect(Object.keys(result)).toEqual(["__proto__", "a"]);
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")?.value).toEqual({ isAdmin: true });
    expect(({} as any).isAdmin).toBeUndefined();
  });

  test("rules apply under a __proto__ key", () => {
    const input = JSON.parse('{"__proto__": {"password": "p"}}');
    const result = sanitize(input, { rules: { "__proto__.password": "redact" } });
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")?.value).toEqual({ password: "[REDACTED]" });
  });
});

describe("bug: shared (non-circular) references reuse the first sanitized copy", () => {
  test("the same object under two paths is sanitized per path", () => {
    const address = { city: "NY", street: "Main St" };
    const input = { home: address, work: address };
    const result = sanitize(input, { rules: { "work.street": "redact" } });
    expect(result.home.street).toBe("Main St");
    expect(result.work.street).toBe("[REDACTED]");
  });

  test("redaction on the first path does not leak into the second", () => {
    const card = { number: "4111" };
    const input = { secret: card, public: card };
    const result = sanitize(input, { rules: { "secret.number": "redact" } });
    expect(result.secret.number).toBe("[REDACTED]");
    expect(result.public.number).toBe("4111");
  });

  test("circular references still keep their shape", () => {
    const input: any = { name: "n" };
    input.self = input;
    const result = sanitize(input, { rules: { name: "redact" } });
    expect(result.name).toBe("[REDACTED]");
    expect(result.self).toBe(result);
  });
});

describe("bug: mask / random on an array leaves primitive elements unchanged", () => {
  test("mask on an array of strings masks each element", () => {
    const input = { phones: ["555-1234", "555-9876"] };
    const result = sanitize(input, { rules: { phones: "mask" } });
    expect(result.phones).toEqual(["********", "********"]);
  });

  test("mask on a nested array (plain key rule) masks each element", () => {
    const input = { user: { phones: ["555-1234"] } };
    const result = sanitize(input, { rules: { phones: "mask" } });
    expect(result.user.phones).toEqual(["********"]);
  });

  test("mask on an array of objects keeps recursing like mask on an object", () => {
    const input = { list: [{ a: "x" }, "abc"] };
    const result = sanitize(input, { rules: { list: "mask" } });
    expect(result.list).toEqual([{ a: "x" }, "***"]);
  });

  test("element-level rules still win over the array's mode", () => {
    const input = { phones: ["1", "2"] };
    const result = sanitize(input, { rules: { phones: "mask", "phones[1]": "redact" } });
    expect(result.phones).toEqual(["*", "[REDACTED]"]);
  });

  test("random on a nested array matched by a plain key randomizes it", () => {
    const input = { info: { pins: [1111, 2222, 3333] } };
    const result = sanitize(input, {
      rules: { pins: "random" },
      randomGenerators: { number: () => 7 },
    });
    expect(result.info.pins).not.toEqual([1111, 2222, 3333]);
    expect(result.info.pins).toHaveLength(3);
    result.info.pins.forEach((p: unknown) => expect(typeof p).toBe("number"));
  });

  test("random on an array matched by a glob rule randomizes it", () => {
    const input = { users: [{ codes: ["abc", "def"] }] };
    const result = sanitize(input, { rules: { "users[*].codes": "random" } });
    expect(result.users[0].codes).toHaveLength(2);
    expect(result.users[0].codes).not.toEqual(["abc", "def"]);
  });
});

describe("bug: keyMatchAnyLevel: false is ignored for rules", () => {
  test("plain-key rule only matches top-level keys", () => {
    const input = { name: "abc", user: { email: "a@b.com", name: "John" } };
    const rules: SanitizerRules = { name: "redact" };
    const result = sanitize(input, { rules, keyMatchAnyLevel: false });
    expect(result).toEqual({ name: "[REDACTED]", user: { email: "a@b.com", name: "John" } });
  });

  test("default (true) still matches at any level", () => {
    const input = { name: "abc", user: { name: "John" } };
    const result = sanitize(input, { rules: { name: "redact" } });
    expect(result).toEqual({ name: "[REDACTED]", user: { name: "[REDACTED]" } });
  });
});

describe("bug: Date and binary values are turned into plain objects", () => {
  test("preserve keeps a Date as a Date with the same time", () => {
    const d = new Date("2024-01-02T03:04:05Z");
    const result = sanitize({ createdAt: d }, { rules: {} });
    expect(result.createdAt).toBeInstanceOf(Date);
    expect(result.createdAt.getTime()).toBe(d.getTime());
  });

  test("preserve keeps a Buffer's bytes", () => {
    const buf = Buffer.from("hello");
    const result = sanitize({ data: buf }, { rules: {} });
    expect(Buffer.isBuffer(result.data)).toBe(true);
    expect(result.data.toString()).toBe("hello");
  });

  test("Date inside an array is preserved", () => {
    const d = new Date(0);
    const result = sanitize({ list: [d] }, { rules: {} });
    expect(result.list[0]).toBeInstanceOf(Date);
    expect(result.list[0].getTime()).toBe(0);
  });

  test("mask on a Date masks it instead of returning {}", () => {
    const result = sanitize({ dob: new Date("1990-05-05") }, { rules: { dob: "mask" } });
    expect(result.dob).toBe("********");
  });

  test("random on a Date returns randomString (or the object generator)", () => {
    const d = new Date(0);
    expect(sanitize({ d }, { rules: { d: "random" } }).d).toBe("[random]");
    expect(sanitize({ d }, { rules: { d: "random" }, randomGenerators: { object: () => "OBJ" } }).d).toBe("OBJ");
  });

  test("the caller's Date is not shared with the result", () => {
    const d = new Date(0);
    const result = sanitize({ d }, { rules: {} });
    expect(result.d).not.toBe(d);
  });
});

describe("bug: options argument is required at runtime", () => {
  test("sanitize(input) without options returns an equal copy", () => {
    const input = { a: 1, b: { c: "x" } };
    expect((sanitize as (i: unknown) => unknown)(input)).toEqual(input);
  });
});

describe("input is never mutated", () => {
  test("deep input stays identical", () => {
    const input = { user: { email: "a@b.com", tags: ["x"] }, list: [{ n: 1 }] };
    const snapshot = JSON.parse(JSON.stringify(input));
    sanitize(input, { rules: { email: "redact", tags: "mask", list: "random" } });
    expect(input).toEqual(snapshot);
  });
});

describe("README examples (corrected)", () => {
  test("custom random generators example as written in README", () => {
    const rules: SanitizerRules = {
      password: "random",
      age: "random",
      "user.name": "random",
      "meta.score": "random",
      "**.token": "random",
    };
    const randomFieldGenerators = {
      password: () => "XXX",
      "**.name": () => "ANON",
      "user.surname": () => "SURNAME",
      "meta.score": () => "SCORE",
      "**.token": () => "ANY_TOKEN",
    };
    const input = {
      password: "abc",
      age: 30,
      user: { name: "Alice", surname: "Smith", token: "tok1" },
      meta: { score: 100, token: "tok2" },
      token: "tok3",
    };
    const result = sanitize(input, { rules, randomFieldGenerators });
    expect(typeof result.age).toBe("number");
    expect({ ...result, age: 0 }).toEqual({
      password: "XXX",
      age: 0,
      user: { name: "ANON", surname: "SURNAME", token: "ANY_TOKEN" },
      meta: { score: "SCORE", token: "ANY_TOKEN" },
      token: "ANY_TOKEN",
    });
  });

  test('"*.key" only matches the top-level key', () => {
    const input = { token: "a", user: { token: "b" } };
    const result = sanitize(input, { rules: { "*.token": "redact" } });
    expect(result).toEqual({ token: "[REDACTED]", user: { token: "b" } });
  });

  test("main usage example output", () => {
    const input = {
      user: {
        email: "a@b.com",
        name: "Alice",
        meta: { city: "NY", zip: 12345 },
        contact: { phone: "123-456", address: "Main St" },
      },
      token: "secret",
      arr: [1, 2, 3],
      info: { score: 99 },
    };
    const rules: SanitizerRules = {
      "user.email": "redact",
      "user.*": "mask",
      "user.**": "redact",
      token: "redact",
      arr: "random",
      score: "random",
    };
    const result = sanitize(input, { rules });
    expect(result.user).toEqual({
      email: "[REDACTED]",
      name: "*****",
      meta: { city: "[REDACTED]", zip: "[REDACTED]" },
      contact: { phone: "[REDACTED]", address: "[REDACTED]" },
    });
  });

  test("mask all fields except a few", () => {
    const result = sanitize({ a: 1, b: 2, c: 3 }, { rules: { a: "preserve" }, defaultMode: "mask" });
    expect(result).toEqual({ a: 1, b: "*", c: "*" });
  });

  test("custom randomString example", () => {
    const result = sanitize(
      { foo: "bar", arr: [1, 2, 3], obj: { a: 1 }, list: [{ a: 1 }] },
      { rules: { foo: "random", arr: "random", list: "random" }, randomString: "<RANDOM>" },
    );
    expect(typeof result.foo).toBe("string");
    expect(result.list).toEqual(["<RANDOM>"]);
  });
});

describe("package entry points", () => {
  test("every entry field in package.json points to a file tsup builds", () => {
    const root = resolve(__dirname, "..");
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    const built = ["dist/index.js", "dist/index.cjs", "dist/index.d.ts", "dist/index.d.cts"];
    for (const field of ["main", "module", "types"]) {
      if (pkg[field]) expect(built, field).toContain(pkg[field].replace(/^\.\//, ""));
    }
    if (existsSync(resolve(root, "dist/index.js"))) {
      expect(readFileSync(resolve(root, "dist/index.js"), "utf8")).toMatch(/export\s*\{[^}]*sanitize/);
    }
  });
});
