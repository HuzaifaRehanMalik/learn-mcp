// Shared plumbing for the three widgets: connect to the host with the standard MCP Apps API
// (@modelcontextprotocol/ext-apps), follow the host's theme, and keep the latest tool input and result.
// Nothing here is Claude-specific or ChatGPT-specific.
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { useState, type ReactNode } from "react";
import "./styles.css";

export type ToolState<T> = { app: App | null; input: Record<string, unknown> | null; data: T | null; error: string | null; connected: boolean };

// The tool's structuredContent is the widget's data. If the tool failed (isError), show its text instead.
export function readResult<T>(result: CallToolResult): { data: T | null; error: string | null } {
  if (result.isError) return { data: null, error: result.content?.map((c) => ("text" in c ? c.text : "")).join(" ") || "The tool failed." };
  return { data: (result.structuredContent as T) ?? null, error: null };
}

export function useTool<T>(name: string): ToolState<T> {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true, // the iframe grows and shrinks with the content
    onAppCreated: (a) => {
      // Handlers go on BEFORE connecting, so the first result is never missed.
      a.ontoolinput = (p) => setInput((p.arguments ?? {}) as Record<string, unknown>);
      a.ontoolresult = (r) => {
        const out = readResult<T>(r as CallToolResult);
        setData(out.data);
        setError(out.error);
      };
      a.ontoolcancelled = () => setError("The request was cancelled.");
    },
  });
  useHostStyles(app, app?.getHostContext()); // host colours, fonts and light/dark theme as CSS variables
  return { app, input, data, error: error ?? connectError?.message ?? null, connected: isConnected };
}

export function Shell({ title, state, children }: { title: string; state: ToolState<unknown>; children: ReactNode }) {
  return (
    <main className="card">
      <h1>{title}</h1>
      {state.error ? <p className="error" role="alert">{state.error}</p>
        : !state.data ? <p className="muted" aria-live="polite">Loading…</p>
        : children}
    </main>
  );
}

export const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
