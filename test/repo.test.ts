import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/** The repository is public: no file may carry a machine-specific home directory path. */
describe("repository hygiene", () => {
  const files = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard"])
    .stdout.toString()
    .split("\n")
    .filter(Boolean);

  test("lists files", () => expect(files.length).toBeGreaterThan(5));

  test("no home-directory paths in any file", () => {
    const homePath = /(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Z]:\\Users\\)/;
    const offenders: string[] = [];
    for (const file of files) {
      if (file === "test/repo.test.ts" || file === "bun.lock") continue;
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const m = homePath.exec(text);
      if (m) offenders.push(`${file}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  test("the vendored snapshot records its upstream URL and hash", () => {
    const meta = JSON.parse(readFileSync("data/prices.json", "utf8")).meta;
    expect(meta.url).toStartWith("https://");
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(meta.fetchedAt))).toBe(false);
  });
});
