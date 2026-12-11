// OrderForm: open_order_form gives the company's customers and products; the user fills the form and the
// widget calls create_order itself through the host (app.callServerTool). The server still checks
// everything (company from the token, RLS, prices from the catalog): the widget is only a nicer input.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { money, readResult, Shell, useTool } from "./shared";

type FormData = { customers: { name: string; email: string }[]; products: { name: string; list_price: number }[] };
type Created = { order_id: string; order_date: string; customer: string; total: number; lines: { product: string; quantity: number; line_total: number }[] };
type Line = { product: string; quantity: number };

function OrderForm() {
  const state = useTool<FormData>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  useEffect(() => { // the model may have suggested a customer (tool input) - preselect it
    const email = state.input?.customer_email;
    if (typeof email === "string") setCustomer(email);
  }, [state.input]);

  const d = state.data;
  const price = (name: string) => d?.products.find((p) => p.name === name)?.list_price ?? 0;
  const filled = lines.filter((l) => l.product && l.quantity > 0);
  const total = filled.reduce((s, l) => s + price(l.product) * l.quantity, 0);
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!state.app || !customer || filled.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      const { data, error } = readResult<Created>(await state.app.callServerTool({ name: "create_order", arguments: { customer_email: customer, items: filled } }));
      if (error || !data) { setErr(error ?? "No answer came back. Nothing was saved."); return; }
      setCreated(data);
      // Tell the model quietly, so a follow-up question ("what did I just order?") has the answer.
      await state.app.updateModelContext({ content: [{ type: "text", text: `The user created order ${data.order_id} for ${data.customer}, total ${data.total}, in the order form.` }] });
    } catch (e2) {
      setErr(`Could not create the order: ${(e2 as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <main className="card">
        <h1>Order created</h1>
        <p className="success" role="status">{created.order_id} on {created.order_date} for {created.customer}: total {money(created.total)}.</p>
        <ul>{created.lines.map((l) => <li key={l.product}>{l.product} × {l.quantity} = {money(l.line_total)}</li>)}</ul>
        <button onClick={() => { setCreated(null); setLines([{ product: "", quantity: 1 }]); }}>New order</button>
      </main>
    );
  }

  return (
    <Shell title="New order" state={state}>
      {d && (
        <form onSubmit={submit}>
          <label>Customer
            <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
              <option value="">Choose a customer…</option>
              {d.customers.map((c) => <option key={c.email} value={c.email}>{c.name} ({c.email})</option>)}
            </select>
          </label>
          {lines.map((l, i) => (
            <div className="row" key={i}>
              <select aria-label={`Product ${i + 1}`} value={l.product} onChange={(e) => setLine(i, { product: e.target.value })}>
                <option value="">Choose a product…</option>
                {d.products.map((p) => (
                  <option key={p.name} value={p.name} disabled={lines.some((x, k) => k !== i && x.product === p.name)}>{p.name} ({money(p.list_price)})</option>
                ))}
              </select>
              <input aria-label={`Quantity ${i + 1}`} type="number" min={1} max={1000} value={l.quantity}
                onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(1000, Number(e.target.value) || 1)) })} style={{ width: 80 }} />
              {lines.length > 1 && <button type="button" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, k) => k !== i))}>✕</button>}
            </div>
          ))}
          <div className="row">
            {lines.length < 20 && <button type="button" onClick={() => setLines((ls) => [...ls, { product: "", quantity: 1 }])}>Add product</button>}
            <span className="muted">Estimated total {money(total)} (list prices)</span>
          </div>
          {err && <p className="error" role="alert">{err}</p>}
          <div className="row"><button className="primary" type="submit" disabled={busy || !customer || filled.length === 0}>{busy ? "Saving…" : "Create order"}</button></div>
        </form>
      )}
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
