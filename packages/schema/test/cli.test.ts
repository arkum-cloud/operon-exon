import { expect, test } from "bun:test"
import { Cli } from "../src/cli.js"

test("resumeCommand quotes a path and an id that would break a shell", () => {
  expect(Cli.resumeCommand("claude", "/home/dev/projects", "8d1c4f2a-0000-4000-8000-000000000000")).toBe(
    "cd /home/dev/projects && claude --resume 8d1c4f2a-0000-4000-8000-000000000000",
  )
  expect(Cli.resumeCommand("agy", "/tmp/my work", "id;rm -rf /")).toBe(
    "cd '/tmp/my work' && agy --conversation 'id;rm -rf /'",
  )
  expect(Cli.resumeCommand("claude", "/tmp/it's", "a'b")).toBe("cd '/tmp/it'\\''s' && claude --resume 'a'\\''b'")
})
