// Wrangler bundles *.md as plain text (the "rules" entry in wrangler.jsonc).
declare module "*.md" {
  const text: string;
  export default text;
}
