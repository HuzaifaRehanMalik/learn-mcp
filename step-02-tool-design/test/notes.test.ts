import { expect, it } from "vitest";
import { callTool } from "./helpers";

it("creates, lists, reads and deletes a note", async () => {
  const created = await callTool("create_note", { title: "Call with Ali", body: "Wants a price list on Friday" });
  expect(created.isError).toBeFalsy();
  const id = created.structuredContent.id;
  expect(id).toBeTruthy();

  const listed = await callTool("list_notes");
  expect(listed.structuredContent.notes.map((n: { id: string }) => n.id)).toContain(id);

  const got = await callTool("get_note", { id });
  expect(got.structuredContent.body).toBe("Wants a price list on Friday");

  const deleted = await callTool("delete_note", { id });
  expect(deleted.structuredContent).toMatchObject({ id, deleted: true });

  const gone = await callTool("get_note", { id });
  expect(gone.isError).toBe(true);
});

it("returns a recoverable error for an unknown id", async () => {
  const res = await callTool("get_note", { id: "does-not-exist" });
  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("list_notes");
});

it("rejects an empty title before any code runs", async () => {
  const res = await callTool("create_note", { title: "", body: "x" });
  expect(res.isError).toBe(true);
});
