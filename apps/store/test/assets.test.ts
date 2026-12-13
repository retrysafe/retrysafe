import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildAssetsModule } from "../scripts/build-assets.mjs";
import { assetPaths } from "../src/assets.ts";
import { FONT_FILES } from "../src/brand.ts";
import { handleRequest } from "../src/handler.ts";
import { harness } from "./helpers.ts";

const STORE_DIR = fileURLToPath(new URL("..", import.meta.url));
const read = (...parts: string[]) => readFileSync(join(STORE_DIR, ...parts));

describe("static assets", () => {
  it("ASSETS-1 the packed module is in step with the files under assets/", () => {
    expect(readFileSync(join(STORE_DIR, "src", "assets.generated.ts"), "utf8")).toBe(
      buildAssetsModule(),
    );
  });

  it("ASSETS-2 every font the style names is served, with the licence text beside them", () => {
    const paths = assetPaths();
    for (const f of FONT_FILES) expect(paths, f.file).toContain(`/fonts/${f.file}`);
    expect(paths).toContain("/fonts/OFL.txt");
    expect(paths).toEqual(
      expect.arrayContaining([
        "/favicon.svg",
        "/favicon.png",
        "/favicon-16.png",
        "/share/site.png",
      ]),
    );
    // The report's share image shows the unpublished report's numbers: it is not in the public store.
    expect(paths).not.toContain("/share/report.png");
    const licence = read("assets", "fonts", "OFL.txt").toString("utf8");
    expect(licence).toContain("SIL OPEN FONT LICENSE Version 1.1");
    expect(licence).toContain("@fontsource/hanken-grotesk 5.3.0");
    expect(licence).toContain("@fontsource/martian-mono 5.3.0");
  });

  it("ASSETS-3 the fonts are the Latin subsets of the two npm packages, byte for byte (hashes recorded in the design note)", () => {
    const sha = (file: string) =>
      createHash("sha256")
        .update(read("assets", "fonts", file))
        .digest("hex");
    expect(sha("hanken-grotesk-latin-400-normal.woff2")).toBe(
      "787b3fdd0b7e6d59ae7ce14ce7a41d1a44616584b4c919b527da951972d5d87d",
    );
    expect(sha("hanken-grotesk-latin-800-normal.woff2")).toBe(
      "999ca80394429ddd84f4df688b3ca8ca28cfcbf0a03e2dd75d57d800300a781d",
    );
    expect(sha("martian-mono-latin-500-normal.woff2")).toBe(
      "98f9af6b1f769d57e58f6fd4e53d813be82106c7d24d84213a74836548e44071",
    );
  });

  it("ASSETS-4 the store serves them with long caching for fonts, the right types, and refuses other methods", async () => {
    const h = harness();
    const font = await h.get("/fonts/hanken-grotesk-latin-700-normal.woff2");
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    expect(font.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(font.headers.get("x-content-type-options")).toBe("nosniff");
    expect(font.headers.get("set-cookie")).toBeNull();
    const icon = await h.get("/favicon.ico");
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(icon.headers.get("cache-control")).toBe("public, max-age=86400");
    const head = await h.call(new Request("https://store.test/favicon.svg", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await h.call(
      new Request("https://store.test/favicon.svg", { method: "POST", body: "x" }),
    );
    expect(post.status).toBe(405);
    expect((await h.get("/fonts/nothing.woff2")).status).toBe(404);
    expect((await h.get("/fonts/../handler.ts")).status).toBe(404);
  });

  it("ASSETS-5 the public store holds no report share image, report card file or report numbers", () => {
    expect(existsSync(join(STORE_DIR, "assets", "share", "report.png"))).toBe(false);
    expect(existsSync(join(STORE_DIR, "scripts", "report-card.json"))).toBe(false);
    expect(readdirSync(join(STORE_DIR, "assets", "share"))).toEqual(["site.png"]);
    for (const file of ["build-images.mjs", "card-kit.mjs"]) {
      const script = read("scripts", file).toString("utf8");
      expect(script, file).not.toContain("report-v1-counts");
      expect(script, file).not.toMatch(/serversWithToolFailed/);
    }
    // An image handed in by a deployment is still served only once the report is published.
    expect(read("src", "assets.generated.ts").toString("utf8")).not.toContain("report.png");
  });

  it("ASSETS-6 the site share image is 1200 by 630 and the tab icon is 32 by 32", () => {
    const size = (file: string) => {
      const bytes = read("assets", file);
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    };
    expect(size("share/site.png")).toEqual([1200, 630]);
    expect(size("favicon.png")).toEqual([32, 32]);
    expect(size("favicon-16.png")).toEqual([16, 16]);
  });

  it("ASSETS-8 the email logo is 260 by 72 (shown at 130 by 36), ends at its black edge with transparent corners, is served at /email/logo.png, and is drawn from the site's own .logo rules", async () => {
    const bytes = read("assets", "email", "logo.png");
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([260, 72]);
    // Colour type 6: RGBA, so the corners outside the rounded border can be transparent.
    expect(bytes[25]).toBe(6);
    expect(assetPaths()).toContain("/email/logo.png");
    const res = await harness().get("/email/logo.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const script = read("scripts", "build-email-logo.mjs").toString("utf8");
    expect(script).toContain("const PAD = 0;");
    expect(script).toContain("omitBackground: true");
    const brand = read("src", "brand.ts").toString("utf8");
    for (const rule of [
      ".logo{display:inline-flex;border:2px solid var(--ink);border-radius:6px;overflow:hidden;font-size:20px;font-weight:800;text-decoration:none;line-height:1.3}",
      ".logo span{padding:3px 9px}",
      ".logo span:first-child{background:#FFFFFF;color:var(--ink)}",
      ".logo span:last-child{background:var(--violet);color:#FFFFFF}",
    ]) {
      expect(brand).toContain(rule);
      expect(script).toContain(rule);
    }
  });

  it("ASSETS-8b the four footer icons are 40 by 40 (shown at 20 by 20), transparent, and served at /email/icons/<id>.png", async () => {
    for (const id of ["github", "bluesky", "devto", "x"]) {
      const bytes = read("assets", "email", "icons", `${id}.png`);
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], id).toEqual([40, 40]);
      expect(bytes[25], `${id} is RGBA`).toBe(6);
      expect(assetPaths()).toContain(`/email/icons/${id}.png`);
      const res = await harness().get(`/email/icons/${id}.png`);
      expect(res.status, id).toBe(200);
      expect(res.headers.get("content-type"), id).toBe("image/png");
    }
    const script = read("scripts", "build-email-icons.mjs").toString("utf8");
    expect(script).toContain("CC0-1.0");
    expect(script).toContain("#7A7690");
  });

  it("ASSETS-7 a report file a deployment hands in is served only when REPORT_PUBLISHED is exactly true", async () => {
    const reportAssets = {
      "/share/report.png": {
        type: "image/png",
        size: 3,
        sha256: "00".repeat(32),
        base64: btoa("png"),
      },
    };
    const get = (env: Record<string, string>, method = "GET") => {
      const h = harness(env);
      return handleRequest(new Request("https://store.test/share/report.png", { method }), h.env, {
        reportAssets,
      });
    };
    for (const env of [
      {},
      { REPORT_PUBLISHED: "false" },
      { REPORT_PUBLISHED: "" },
      { REPORT_PUBLISHED: "True" },
      { REPORT_PUBLISHED: "1" },
    ]) {
      expect((await get(env)).status, JSON.stringify(env)).toBe(404);
    }
    const on = await get({ REPORT_PUBLISHED: "true" });
    expect(on.status).toBe(200);
    expect(on.headers.get("content-type")).toBe("image/png");
    expect(await on.text()).toBe("png");
    expect((await get({ REPORT_PUBLISHED: "true" }, "POST")).status).toBe(405);
    // Without a deployment that supplies it, the public store has nothing at that path.
    const bare = harness({ REPORT_PUBLISHED: "true" });
    expect((await bare.get("/share/report.png")).status).toBe(404);
  });
});
