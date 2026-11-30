// The shell reader: splits a Bash line into segments (the commands between ; && || | & and newlines),
// each a list of words with its redirects, heredocs and here-strings. A word is a list of parts:
//   { t: "lit", v, q }  literal text (q: quoted or escaped, so never a glob)
//   { t: "var", name }  $NAME or ${NAME…} (complex: an operator inside ${…})
//   { t: "sub", src }   $(…), `…`, <(…) or >(…); src is read again as a line of its own
// ( and ) become { open } and { close } markers. Arithmetic, brace expansion and zsh forms are not read.
export class Unreadable extends Error {}

const ANSI = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
const decodeAnsi = (s) =>
  s.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|[0-7]{1,3}|.)/gs, (m, e) => {
    if (e[0] === "x" || e[0] === "u") return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return ANSI[e] ?? m;
  });

// The index of the ) that closes a ( opened just before `from`, quotes and nested substitutions read.
function closeParen(src, from) {
  let depth = 1;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "'") i = need(src.indexOf("'", i + 1));
    else if (c === '"') i = closeDouble(src, i + 1);
    else if (c === "`") i = closeTick(src, i + 1);
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  throw new Unreadable("unclosed (");
}
function closeDouble(src, from) {
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === '"') return i;
    else if (c === "`") i = closeTick(src, i + 1);
    else if (c === "$" && src[i + 1] === "(") i = closeParen(src, i + 2);
  }
  throw new Unreadable('unclosed "');
}
function closeTick(src, from) {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i;
  }
  throw new Unreadable("unclosed `");
}
function need(i) {
  if (i < 0) throw new Unreadable("unclosed '");
  return i;
}

const newSeg = (piped = false) => ({ words: [], redirs: [], heredocs: [], herestrings: [], piped, pipesOut: false });

export function lex(src) {
  const items = [];
  let seg = newSeg();
  let word = null;
  let redir = null; // the redirect waiting for its target word
  const heredocsDue = [];
  let i = 0;

  const part = (p) => {
    if (!word) word = { parts: [], quoted: false };
    word.parts.push(p);
  };
  const lit = (v, q) => {
    if (q && word) word.quoted = true;
    part({ t: "lit", v, q });
    if (q) word.quoted = true;
  };
  function endWord() {
    if (!word) return;
    if (redir) {
      if (redir.op === "<<<") seg.herestrings.push(word);
      else if (redir.op === "<<" || redir.op === "<<-") heredocsDue.push({ seg, strip: redir.op === "<<-", delim: plain(word), quoted: word.quoted });
      else seg.redirs.push({ ...redir, target: word });
      redir = null;
    } else seg.words.push(word);
    word = null;
  }
  function endSeg(sep) {
    endWord();
    if (redir) throw new Unreadable("redirect without a target");
    const piped = sep === "|" || sep === "|&";
    seg.pipesOut = piped;
    if (seg.words.length || seg.redirs.length || seg.heredocs.length || seg.herestrings.length || heredocsDue.some((h) => h.seg === seg)) items.push(seg);
    seg = newSeg(piped);
  }
  // Heredoc bodies start on the line after their operator.
  function readHeredocs() {
    for (const h of heredocsDue.splice(0)) {
      const lines = [];
      for (;;) {
        if (i >= src.length) break;
        let end = src.indexOf("\n", i);
        if (end < 0) end = src.length;
        const line = src.slice(i, end);
        i = end + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        lines.push(line);
      }
      h.seg.heredocs.push({ body: lines.join("\n"), quoted: h.quoted });
    }
  }

  while (i < src.length) {
    const c = src[i];
    const c2 = src.slice(i, i + 2);
    if (c === "\\") {
      if (src[i + 1] === "\n") i += 2;
      else {
        lit(src[i + 1] ?? "", true);
        i += 2;
      }
    } else if (c === "'") {
      const end = need(src.indexOf("'", i + 1));
      lit(src.slice(i + 1, end), true);
      i = end + 1;
    } else if (c2 === "$'") {
      let end = i + 2;
      while (end < src.length && src[end] !== "'") end += src[end] === "\\" ? 2 : 1;
      if (end >= src.length) throw new Unreadable("unclosed $'");
      lit(decodeAnsi(src.slice(i + 2, end)), true);
      i = end + 1;
    } else if (c === '"') {
      const end = closeDouble(src, i + 1);
      readDouble(src.slice(i + 1, end));
      i = end + 1;
    } else if (c === "$" || c === "`") {
      i = expansion(src, i, part, false);
    } else if ((c === "<" || c === ">") && src[i + 1] === "(" && !word) {
      const end = closeParen(src, i + 2);
      part({ t: "sub", src: src.slice(i + 2, end), proc: c });
      i = end + 1;
    } else if (/[ \t]/.test(c)) {
      endWord();
      i++;
    } else if (c === "#" && !word) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "\n") {
      endSeg("\n");
      i++;
      readHeredocs();
    } else if (c2 === "&>" || c === ">" || c === "<") {
      // A word of digits right before the operator is the descriptor it sets.
      let fd = null;
      if (word && word.parts.length === 1 && word.parts[0].t === "lit" && !word.quoted && /^\d+$/.test(word.parts[0].v)) {
        fd = word.parts[0].v;
        word = null;
      } else endWord();
      if (redir) throw new Unreadable("two redirects in a row");
      const op = /^(&>>|&>|>>|>\||>&|<<<|<<-|<<|<&|<>|>|<)/.exec(src.slice(i))[1];
      redir = { op, fd };
      i += op.length;
    } else if (c === "(" && !word) {
      endSeg(";");
      items.push({ open: true });
      i++;
    } else if (c === ")") {
      endSeg(";");
      items.push({ close: true });
      i++;
    } else if (c === ";" || c === "&" || c === "|") {
      const op = /^(&&|\|\||;;|\|&|;|\||&)/.exec(src.slice(i))[1];
      endSeg(op);
      i += op.length;
    } else {
      lit(c, false);
      i++;
    }
  }
  endSeg("end");
  if (heredocsDue.length) readHeredocs();
  return items;

  function readDouble(body) {
    if (!word) word = { parts: [], quoted: true };
    word.quoted = true;
    let j = 0;
    let text = "";
    const flush = () => {
      if (text) part({ t: "lit", v: text, q: true });
      text = "";
    };
    while (j < body.length) {
      const d = body[j];
      if (d === "\\" && /[$`"\\\n]/.test(body[j + 1] ?? "")) {
        if (body[j + 1] !== "\n") text += body[j + 1];
        j += 2;
      } else if (d === "$" || d === "`") {
        flush();
        j = expansion(body, j, part, true);
      } else {
        text += d;
        j++;
      }
    }
    flush();
  }
}

// An expansion at s[i] ($… or a backtick): adds its part, returns the index after it.
function expansion(s, i, part, quoted) {
  if (s[i] === "`") {
    const end = closeTick(s, i + 1);
    part({ t: "sub", src: s.slice(i + 1, end).replace(/\\([`$\\])/g, "$1") });
    return end + 1;
  }
  if (s.startsWith("$((", i)) {
    const end = closeParen(s, i + 2);
    part({ t: "var", name: "", complex: true });
    return end + 1;
  }
  if (s[i + 1] === "(") {
    const end = closeParen(s, i + 2);
    part({ t: "sub", src: s.slice(i + 2, end) });
    return end + 1;
  }
  if (s[i + 1] === "{") {
    const end = s.indexOf("}", i + 2);
    if (end < 0) throw new Unreadable("unclosed ${");
    const inner = s.slice(i + 2, end);
    const name = /^[A-Za-z_]\w*/.exec(inner)?.[0] ?? "";
    part({ t: "var", name, complex: name !== inner });
    return end + 1;
  }
  const m = /^[A-Za-z_]\w*|^[0-9@*#?$!-]/.exec(s.slice(i + 1));
  if (!m) {
    part({ t: "lit", v: "$", q: quoted });
    return i + 1;
  }
  part({ t: "var", name: m[0] });
  return i + 1 + m[0].length;
}

// Word helpers.
export const dyn = (w) => w.parts.some((p) => p.t !== "lit");
// The word's text when it is fully literal, else null.
export const plain = (w) => (dyn(w) ? null : w.parts.map((p) => p.v).join(""));
// The word as written, with expansions shown as $NAME or $(…).
export const shown = (w) => w.parts.map((p) => (p.t === "lit" ? p.v : p.t === "var" ? `$${p.name}` : "$(…)")).join("");
export const hasGlob = (w) => w.parts.some((p) => p.t === "lit" && !p.q && /[*?[]/.test(p.v));
export const subsOf = (w) => w.parts.filter((p) => p.t === "sub").map((p) => p.src);
export const litWord = (v) => ({ parts: [{ t: "lit", v, q: true }], quoted: true });
