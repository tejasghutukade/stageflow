#!/usr/bin/env node
// Stand-in for `docker` that appends its argv to ARGV_LOG_FILE as one JSON array per line.
// A command that pipes through base64 gets "hello world\n" back.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.ARGV_LOG_FILE, `${JSON.stringify(args)}\n`);
if (args.some((arg) => arg.includes("base64"))) process.stdout.write("aGVsbG8gd29ybGQK");
