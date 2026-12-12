import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

const CADDY_DIRECTIVES = new Set([
  "abort",
  "acme_server",
  "basic_auth",
  "basicauth",
  "bind",
  "encode",
  "error",
  "file_server",
  "forward_auth",
  "handle",
  "handle_errors",
  "handle_path",
  "header",
  "import",
  "invoke",
  "log",
  "log_append",
  "log_skip",
  "map",
  "method",
  "metrics",
  "php_fastcgi",
  "push",
  "redir",
  "request_body",
  "request_header",
  "respond",
  "reverse_proxy",
  "rewrite",
  "root",
  "route",
  "templates",
  "tls",
  "tracing",
  "try_files",
  "uri",
  "vars",
]);

const caddyfileLanguage = StreamLanguage.define({
  startState: () => ({}),
  token(stream) {
    if (stream.eatSpace()) return null;

    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }

    if (stream.peek() === '"') {
      stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const ch = stream.next();
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          break;
        }
      }
      return "string";
    }

    if (stream.peek() === "`") {
      stream.next();
      while (!stream.eol()) {
        if (stream.next() === "`") break;
      }
      return "string";
    }

    if (stream.match(/^\{[^{}\s]+\}/)) {
      return "variableName.special";
    }

    if (stream.match(/^@[a-zA-Z0-9_.-]+/)) {
      return "labelName";
    }

    if (stream.match(/^[{}]/)) {
      return "brace";
    }

    if (stream.match(/^(?:https?:\/\/|:[0-9]{1,5}\b)[a-zA-Z0-9._:/-]*/)) {
      return "url";
    }

    if (stream.match(/^[0-9]+(?:\.[0-9]+)?(?:ms|s|m|h|d|KB|MB|GB|KiB|MiB|GiB)?\b/)) {
      return "number";
    }

    if (stream.match(/^[a-zA-Z_][a-zA-Z0-9_.-]*/)) {
      const word = stream.current();
      if (CADDY_DIRECTIVES.has(word)) return "keyword";
      if (word === "internal" || word === "gzip" || word === "zstd" || word === "on" || word === "off") {
        return "atom";
      }
      return "propertyName";
    }

    stream.next();
    return null;
  },
});

const labopsEditorTheme = EditorView.theme(
  {
    "&": {
      color: "#f1f5f9",
      backgroundColor: "#020617",
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    },
    ".cm-content": {
      caretColor: "#22d3ee",
      padding: "8px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#22d3ee",
      borderLeftWidth: "2px",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(56, 189, 248, 0.38)",
      },
    ".cm-selectionBackground": {
      backgroundColor: "rgba(56, 189, 248, 0.22)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "rgba(56, 189, 248, 0.14)",
      outline: "1px solid rgba(56, 189, 248, 0.3)",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(148, 163, 184, 0.08)",
    },
    ".cm-gutters": {
      backgroundColor: "#060c1a",
      color: "#64748b",
      borderRight: "1px solid #1e293b",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#0f172a",
      color: "#38bdf8",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "#1e293b",
      border: "1px solid #334155",
      color: "#94a3b8",
    },
    ".cm-matchingBracket, .cm-nonmatchingBracket": {
      backgroundColor: "rgba(34, 211, 238, 0.2)",
      outline: "1px solid rgba(34, 211, 238, 0.45)",
    },
    ".cm-searchMatch": {
      backgroundColor: "rgba(250, 204, 21, 0.25)",
      outline: "1px solid rgba(250, 204, 21, 0.5)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(34, 211, 238, 0.35)",
    },
    ".cm-panels": {
      backgroundColor: "#0f172a",
      color: "#e2e8f0",
      borderColor: "#1e293b",
    },
    ".cm-tooltip": {
      border: "1px solid #334155",
      backgroundColor: "#0f172a",
      color: "#e2e8f0",
    },
  },
  { dark: true }
);

const labopsHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.moduleKeyword], color: "#c084fc", fontWeight: "500" },
  { tag: [t.atom, t.bool, t.special(t.variableName)], color: "#fbbf24" },
  { tag: [t.number, t.integer, t.float], color: "#fb923c" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#34d399" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "#64748b", fontStyle: "italic" },
  { tag: [t.propertyName, t.attributeName], color: "#38bdf8" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "#e2e8f0" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: "#60a5fa" },
  { tag: [t.typeName, t.className, t.tagName, t.namespace], color: "#2dd4bf" },
  { tag: [t.operator, t.punctuation, t.separator, t.brace, t.bracket], color: "#94a3b8" },
  { tag: [t.url, t.link], color: "#38bdf8", textDecoration: "underline" },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3], color: "#22d3ee", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700", color: "#f8fafc" },
  { tag: t.emphasis, fontStyle: "italic", color: "#cbd5e1" },
  { tag: [t.meta, t.processingInstruction], color: "#a78bfa" },
  { tag: t.invalid, color: "#fb7185", textDecoration: "underline wavy" },
]);

export const labopsDarkTheme: Extension = [
  labopsEditorTheme,
  syntaxHighlighting(labopsHighlightStyle),
];

const labopsLightEditorTheme = EditorView.theme(
  {
    "&": {
      color: "#0f172a",
      backgroundColor: "#eef2f7",
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    },
    ".cm-content": {
      caretColor: "#0284c7",
      padding: "8px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#0284c7",
      borderLeftWidth: "2px",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(2, 132, 199, 0.3)",
      },
    ".cm-selectionBackground": {
      backgroundColor: "rgba(2, 132, 199, 0.16)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "rgba(2, 132, 199, 0.12)",
      outline: "1px solid rgba(2, 132, 199, 0.3)",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(15, 23, 42, 0.05)",
    },
    ".cm-gutters": {
      backgroundColor: "#e2e8f0",
      color: "#64748b",
      borderRight: "1px solid #cbd5e1",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#cbd5e1",
      color: "#0369a1",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "#e2e8f0",
      border: "1px solid #94a3b8",
      color: "#334155",
    },
    ".cm-matchingBracket, .cm-nonmatchingBracket": {
      backgroundColor: "rgba(8, 145, 178, 0.18)",
      outline: "1px solid rgba(8, 145, 178, 0.45)",
    },
    ".cm-searchMatch": {
      backgroundColor: "rgba(250, 204, 21, 0.35)",
      outline: "1px solid rgba(202, 138, 4, 0.55)",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "rgba(14, 165, 233, 0.28)",
    },
    ".cm-panels": {
      backgroundColor: "#e2e8f0",
      color: "#0f172a",
      borderColor: "#cbd5e1",
    },
    ".cm-tooltip": {
      border: "1px solid #94a3b8",
      backgroundColor: "#eef2f7",
      color: "#0f172a",
    },
  },
  { dark: false }
);

const labopsLightHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.moduleKeyword], color: "#7e22ce", fontWeight: "600" },
  { tag: [t.atom, t.bool, t.special(t.variableName)], color: "#b45309" },
  { tag: [t.number, t.integer, t.float], color: "#c2410c" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#047857" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "#64748b", fontStyle: "italic" },
  { tag: [t.propertyName, t.attributeName], color: "#0369a1" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "#0f172a" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: "#1d4ed8" },
  { tag: [t.typeName, t.className, t.tagName, t.namespace], color: "#0f766e" },
  { tag: [t.operator, t.punctuation, t.separator, t.brace, t.bracket], color: "#475569" },
  { tag: [t.url, t.link], color: "#0284c7", textDecoration: "underline" },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3], color: "#0e7490", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700", color: "#0f172a" },
  { tag: t.emphasis, fontStyle: "italic", color: "#334155" },
  { tag: [t.meta, t.processingInstruction], color: "#6d28d9" },
  { tag: t.invalid, color: "#be123c", textDecoration: "underline wavy" },
]);

export const labopsLightTheme: Extension = [
  labopsLightEditorTheme,
  syntaxHighlighting(labopsLightHighlightStyle),
];

function getBaseName(path: string): string {
  const parts = path.split("/");
  return (parts[parts.length - 1] ?? path).toLowerCase();
}

export function getLanguageExtensions(path: string): Extension[] {
  const base = getBaseName(path);

  if (base.endsWith(".yml") || base.endsWith(".yaml")) return [yaml()];
  if (base.endsWith(".py") || base.endsWith(".pyw")) return [python()];
  if (base.endsWith(".json") || base.endsWith(".jsonc")) return [json()];
  if (base.endsWith(".md") || base.endsWith(".markdown")) return [markdown()];
  if (base.endsWith(".ts") || base.endsWith(".tsx") || base.endsWith(".mts") || base.endsWith(".cts")) {
    return [javascript({ typescript: true, jsx: base.endsWith(".tsx") })];
  }
  if (base.endsWith(".js") || base.endsWith(".jsx") || base.endsWith(".mjs") || base.endsWith(".cjs")) {
    return [javascript({ jsx: base.endsWith(".jsx") })];
  }
  if (base.endsWith(".html") || base.endsWith(".htm")) return [html()];
  if (base.endsWith(".css") || base.endsWith(".scss")) return [css()];
  if (base.endsWith(".sql")) return [sql()];
  if (base.endsWith(".toml")) return [StreamLanguage.define(toml)];

  if (base === "caddyfile" || base.startsWith("caddyfile.") || base.endsWith(".caddy")) {
    return [caddyfileLanguage];
  }
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) {
    return [StreamLanguage.define(dockerFile)];
  }
  if (base === "nginx.conf" || base.endsWith(".nginx")) {
    return [StreamLanguage.define(nginx)];
  }
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base.endsWith(".env") ||
    base.endsWith(".ini") ||
    base.endsWith(".service") ||
    base.endsWith(".timer") ||
    base.endsWith(".socket") ||
    base.endsWith(".target") ||
    base.endsWith(".mount") ||
    base.endsWith(".path") ||
    base.endsWith(".network") ||
    base.endsWith(".netdev") ||
    base.endsWith(".conf") ||
    base.endsWith(".cfg") ||
    base.endsWith(".properties")
  ) {
    return [StreamLanguage.define(properties)];
  }
  if (
    base.endsWith(".sh") ||
    base.endsWith(".bash") ||
    base.endsWith(".zsh") ||
    base === ".bashrc" ||
    base === ".profile" ||
    base === ".zshrc"
  ) {
    return [StreamLanguage.define(shell)];
  }

  return [];
}

export function getLanguageLabel(path: string): string {
  const base = getBaseName(path);

  if (base.endsWith(".yml") || base.endsWith(".yaml")) return "YAML";
  if (base.endsWith(".py") || base.endsWith(".pyw")) return "Python";
  if (base.endsWith(".json") || base.endsWith(".jsonc")) return "JSON";
  if (base.endsWith(".md") || base.endsWith(".markdown")) return "Markdown";
  if (base.endsWith(".tsx")) return "TSX";
  if (base.endsWith(".ts") || base.endsWith(".mts") || base.endsWith(".cts")) return "TypeScript";
  if (base.endsWith(".jsx")) return "JSX";
  if (base.endsWith(".js") || base.endsWith(".mjs") || base.endsWith(".cjs")) return "JavaScript";
  if (base.endsWith(".html") || base.endsWith(".htm")) return "HTML";
  if (base.endsWith(".css") || base.endsWith(".scss")) return "CSS";
  if (base.endsWith(".sql")) return "SQL";
  if (base.endsWith(".toml")) return "TOML";
  if (base === "caddyfile" || base.startsWith("caddyfile.") || base.endsWith(".caddy")) return "Caddyfile";
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) return "Dockerfile";
  if (base === "nginx.conf" || base.endsWith(".nginx")) return "Nginx";
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return "ENV";
  if (
    base.endsWith(".service") ||
    base.endsWith(".timer") ||
    base.endsWith(".socket") ||
    base.endsWith(".target") ||
    base.endsWith(".mount")
  ) {
    return "Systemd";
  }
  if (base.endsWith(".ini") || base.endsWith(".conf") || base.endsWith(".cfg") || base.endsWith(".properties")) {
    return "INI / Conf";
  }
  if (
    base.endsWith(".sh") ||
    base.endsWith(".bash") ||
    base.endsWith(".zsh") ||
    base === ".bashrc" ||
    base === ".profile" ||
    base === ".zshrc"
  ) {
    return "Shell";
  }
  return "Plain Text";
}
