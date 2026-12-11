// SalesChart: a bar chart of get_sales_summary's groups (revenue). The buttons regroup the same date range
// by month, product or customer through app.callServerTool. Plain SVG: no chart library in the bundle.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, readResult, Shell, useTool } from "./shared";

type Group = { key: string; orders: number; units: number; revenue: number };
type Summary = { group_by: "month" | "product" | "customer"; groups: Group[]; groups_total: number; total: { orders: number; units: number; revenue: number } };

function Bars({ groups }: { groups: Group[] }) {
  const max = Math.max(1, ...groups.map((g) => g.revenue));
  const rowH = 26, labelW = 140, width = 560;
  return (
    <svg viewBox={`0 0 ${width} ${groups.length * rowH}`} width="100%" role="img" aria-label="Revenue by group">
      {groups.map((g, i) => {
        const w = Math.max(2, ((width - labelW - 90) * g.revenue) / max);
        return (
          <g key={g.key} transform={`translate(0 ${i * rowH})`}>
            <title>{`${g.key}: ${money(g.revenue)} (${g.orders} orders, ${g.units} units)`}</title>
            <text className="axis" x={labelW - 6} y={17} textAnchor="end">{g.key.length > 20 ? g.key.slice(0, 19) + "…" : g.key}</text>
            <rect className="bar" x={labelW} y={5} width={w} height={rowH - 10} rx={3} />
            <text className="axis" x={labelW + w + 6} y={17}>{money(g.revenue)}</text>
          </g>
        );
      })}
    </svg>
  );
}

function SalesChart() {
  const state = useTool<Summary>("SalesChart");
  const [view, setView] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (state.data) { setView(state.data); setErr(null); } }, [state.data]);

  async function regroup(group_by: Summary["group_by"]) {
    if (!state.app || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const { data, error } = readResult<Summary>(await state.app.callServerTool({ name: "get_sales_summary", arguments: { ...state.input, group_by } }));
      if (error || !data) setErr(error ?? "No data came back.");
      else setView(data);
    } catch (e) {
      setErr(`Could not regroup: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="Sales" state={state}>
      {view && (
        <>
          <div className="row" role="group" aria-label="Group by">
            {(["month", "product", "customer"] as const).map((g) => (
              <button key={g} aria-pressed={view.group_by === g} disabled={busy} onClick={() => regroup(g)}>By {g}</button>
            ))}
          </div>
          {err && <p className="error" role="alert">{err}</p>}
          {view.groups.length === 0 ? <p>No sales in that range.</p> : <Bars groups={view.groups} />}
          <p className="muted">
            Total {money(view.total.revenue)} from {view.total.orders} order(s), {view.total.units} unit(s)
            {view.groups_total > view.groups.length ? `. Top ${view.groups.length} of ${view.groups_total} shown.` : "."}
          </p>
        </>
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
