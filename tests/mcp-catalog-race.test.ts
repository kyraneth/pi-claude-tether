import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import { cleanupMcpConfigFiles, writeSchemaFile } from "../src/mcp-config";

async function listTools(schemaPath: string) {
  const child = spawn(
    process.execPath,
    [
      new URL("../src/mcp-schema-server.cjs", import.meta.url).pathname,
      schemaPath,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  try {
    child.stdin.end(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
    );
    for await (const line of lines) return JSON.parse(line).result.tools;
    throw new Error("MCP schema server closed without a tools/list response");
  } finally {
    lines.close();
    await closed;
  }
}

describe("immutable MCP schema staging", () => {
  it("keeps an earlier launch's complete catalog when another catalog is staged first", async () => {
    const nested = {
      type: "object",
      properties: {
        value: { type: "string" },
        nested: {
          type: "array",
          items: { type: "object", properties: { label: { type: "string" } } },
        },
      },
    };
    const a = Array.from({ length: 24 }, (_, i) => ({
      name: `fixture_${i}`,
      description: `Fixture ${i}`,
      inputSchema: nested,
    }));
    const b = [
      {
        ...a[0],
        inputSchema: {
          type: "object",
          properties: { value: { type: "number" } },
        },
      },
      { ...a[1], name: "only_in_b" },
    ];
    const first = writeSchemaFile(a);
    const second = writeSchemaFile(b);
    try {
      const [actualA, actualB] = await Promise.all([
        listTools(first.schemaPath),
        listTools(second.schemaPath),
      ]);
      expect(
        actualA.map(({ name, description, inputSchema }: any) => ({
          name,
          description,
          inputSchema,
        })),
      ).toEqual(a);
      expect(
        actualB.map(({ name, description, inputSchema }: any) => ({
          name,
          description,
          inputSchema,
        })),
      ).toEqual(b);
      expect(writeSchemaFile(a)).toMatchObject({
        schemaPath: first.schemaPath,
        changed: false,
      });
    } finally {
      cleanupMcpConfigFiles();
    }
  });
});
