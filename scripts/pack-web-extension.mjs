#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildExtensionZipBuffer } from "../src/web-bridge-pack.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = resolve(ROOT_DIR, "extensions", "remodeck-web-bridge");
const OUT_DIR = resolve(ROOT_DIR, "dist");

const result = await buildExtensionZipBuffer(EXT_DIR);
await mkdir(OUT_DIR, { recursive: true });
const outPath = resolve(OUT_DIR, result.filename);
await writeFile(outPath, result.buffer);

process.stdout.write(`Packed ${result.filename} (${result.files.length} files, ${result.buffer.length} bytes) -> ${outPath}\n`);
