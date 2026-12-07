import { expect, it } from "vitest";
import { callTool, rpc } from "./helpers";

it("publishes the note:// template", async () => {
  const { result } = await rpc("resources/templates/list");
  expect(result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toContain("note://{id}");
});

it("lists a new note as a resource and reads it back over MCP", async () => {
  const created = await callTool("create_note", { title: "Call with Sara", body: "Send the Q1 price list" });
  const uri = `note://${created.structuredContent.id}`;

  const listed = await rpc("resources/list");
  expect(listed.result.resources).toContainEqual(expect.objectContaining({ uri, name: "Call with Sara" }));

  const read = await rpc("resources/read", { uri });
  expect(read.result.contents[0].uri).toBe(uri);
  expect(read.result.contents[0].text).toContain("Send the Q1 price list");

  await callTool("delete_note", { id: created.structuredContent.id });
  const gone = await rpc("resources/list");
  expect(gone.result.resources.map((r: { uri: string }) => r.uri)).not.toContain(uri);
});

it("answers resource-not-found for an unknown note", async () => {
  const res = await rpc("resources/read", { uri: "note://does-not-exist" });
  expect(res.error).toBeDefined();
  expect(res.result).toBeUndefined();
});

it("offers summarize_notes and fills in the optional tag", async () => {
  const listed = await rpc("prompts/list");
  const prompt = listed.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
  expect(prompt.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);

  const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} });
  expect(all.result.messages[0].content.text).toContain("all of my notes");

  const tagged = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "Karachi Foods" } });
  expect(tagged.result.messages[0].content.text).toContain('"Karachi Foods"');
  expect(tagged.result.messages[0].content.text).toContain("list_notes");
});
