// A small HCL block scanner: enough of the language to list blocks, their labels, their attributes
// and where they are (file:line), with no Terraform and no init. It is not an evaluator: an
// attribute's value is the source text of its expression.
//
// parseHcl(src) -> [{kind: "attr", name, expr, line} | {kind: "block", type, labels, line, items}]

const IDENT = /[A-Za-z_][\w-]*/y;

export function parseHcl(src) {
  const n = src.length;
  const starts = [0];
  for (let k = 0; k < n; k++) if (src.charCodeAt(k) === 10) starts.push(k + 1);
  const lineAt = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let i = 0;

  // i is at an opening quote; leaves i after the closing one.
  const skipString = () => {
    i++;
    while (i < n) {
      const c = src[i];
      if (c === "\\") i += 2;
      else if ((c === "$" || c === "%") && src[i + 1] === c && src[i + 2] === "{") i += 3; // $${ and %%{ escape
      else if ((c === "$" || c === "%") && src[i + 1] === "{") {
        i += 2;
        skipTemplate();
      } else if (c === '"') {
        i++;
        return;
      } else if (c === "\n") return; // an unterminated string ends at the line
      else i++;
    }
  };
  // i is just after `${`; leaves i after the matching `}`.
  const skipTemplate = () => {
    let depth = 1;
    while (i < n && depth > 0) {
      const c = src[i];
      if (c === '"') skipString();
      else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        depth--;
        i++;
      } else i++;
    }
  };
  const skipToEol = () => {
    while (i < n && src[i] !== "\n") i++;
  };
  const skipBlank = () => {
    // whitespace, newlines, commas and comments
    for (;;) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ",") i++;
      else if (c === "#" || (c === "/" && src[i + 1] === "/")) skipToEol();
      else if (c === "/" && src[i + 1] === "*") {
        const e = src.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
      } else return;
    }
  };
  const skipInline = () => {
    while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\r")) i++;
  };

  const readExpr = () => {
    skipInline();
    const chunks = [];
    let from = i;
    let depth = 0;
    const cut = () => {
      chunks.push(src.slice(from, i));
    };
    while (i < n) {
      const c = src[i];
      if (c === '"') skipString();
      else if (c === "<" && src[i + 1] === "<") {
        const m = /^<<-?([A-Za-z_]\w*)[ \t]*\r?\n/.exec(src.slice(i, i + 200));
        if (!m) {
          i++;
          continue;
        }
        const id = m[1];
        i += m[0].length;
        // the heredoc ends at the first line holding only its marker
        for (;;) {
          let e = src.indexOf("\n", i);
          if (e < 0) e = n;
          const line = src.slice(i, e).trim();
          if (line === id) {
            i = e; // leave the newline
            break;
          }
          if (e >= n) {
            i = n;
            break;
          }
          i = e + 1;
        }
      } else if (c === "#" || (c === "/" && src[i + 1] === "/")) {
        cut();
        skipToEol();
        from = i;
      } else if (c === "/" && src[i + 1] === "*") {
        cut();
        const e = src.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
        from = i;
      } else if (c === "(" || c === "[" || c === "{") {
        depth++;
        i++;
      } else if (c === ")" || c === "]") {
        depth--;
        i++;
      } else if (c === "}") {
        if (depth === 0) break;
        depth--;
        i++;
      } else if (c === "," && depth === 0) break;
      else if (c === "\n" && depth <= 0) break;
      else i++;
    }
    cut();
    return chunks.join("").trim();
  };

  const parseItems = (isBody) => {
    const items = [];
    for (;;) {
      skipBlank();
      if (i >= n) return items;
      const c = src[i];
      if (c === "}") {
        i++;
        if (isBody) return items;
        continue;
      }
      const start = i;
      let name;
      if (c === '"') {
        const s = i + 1;
        skipString();
        name = src.slice(s, i - 1);
      } else {
        IDENT.lastIndex = i;
        const m = IDENT.exec(src);
        if (!m) {
          skipToEol();
          continue;
        }
        name = m[0];
        i += name.length;
      }
      const line = lineAt(start);
      skipInline();
      const d = src[i];
      if ((d === "=" && src[i + 1] !== "=" && src[i + 1] !== ">") || d === ":") {
        i++;
        items.push({ kind: "attr", name, expr: readExpr(), line });
        continue;
      }
      // a block: labels (quoted or bare), then `{`
      const labels = [];
      let ok = false;
      for (;;) {
        skipInline();
        const e = src[i];
        if (e === '"') {
          const s = i + 1;
          skipString();
          labels.push(src.slice(s, i - 1));
        } else if (e === "{") {
          i++;
          ok = true;
          break;
        } else {
          IDENT.lastIndex = i;
          const m = IDENT.exec(src);
          if (!m) break;
          labels.push(m[0]);
          i += m[0].length;
        }
      }
      if (!ok) {
        skipToEol();
        continue;
      }
      items.push({ kind: "block", type: name, labels, line, items: parseItems(true) });
    }
  };
  return parseItems(false);
}

/** The attributes of an object expression `{ a = 1, b = "x" }` as {name: exprText}. */
export function objectAttrs(expr) {
  const t = String(expr ?? "").trim();
  if (!t.startsWith("{")) return {};
  const inner = t.slice(1, t.lastIndexOf("}") < 0 ? undefined : t.lastIndexOf("}"));
  const o = {};
  for (const it of parseHcl(inner)) if (it.kind === "attr") o[it.name] = it.expr;
  return o;
}

/** "text" -> text when the expression is one plain string with no interpolation; a bare number, true, false or null as written; otherwise null. */
export function literal(expr) {
  const t = String(expr ?? "").trim();
  let m = /^"((?:[^"\\$%]|\\.|\$\$\{|%%\{|[$%](?!\{))*)"$/.exec(t);
  if (m) return m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\").replace(/\\n/g, "\n");
  m = /^(-?\d+(?:\.\d+)?|true|false|null)$/.exec(t);
  return m ? m[1] : null;
}
