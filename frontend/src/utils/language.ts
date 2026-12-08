// Colours GitHub uses for common languages; others get a stable colour from their name.
const COLORS: Record<string, string> = {
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Python: "#3572A5",
  Java: "#b07219",
  Kotlin: "#A97BFF",
  Go: "#00ADD8",
  Rust: "#dea584",
  Ruby: "#701516",
  PHP: "#4F5D95",
  "C#": "#178600",
  "C++": "#f34b7d",
  C: "#555555",
  Swift: "#F05138",
  Dart: "#00B4AB",
  HTML: "#e34c26",
  CSS: "#563d7c",
  SCSS: "#c6538c",
  Shell: "#89e051",
  PowerShell: "#012456",
  Dockerfile: "#384d54",
  Vue: "#41b883",
  Svelte: "#ff3e00",
  "Jupyter Notebook": "#DA5B0B",
  HCL: "#844FBA",
  Makefile: "#427819",
  Mako: "#7e858d",
  Lua: "#000080",
  Elixir: "#6e4a7e",
  Scala: "#c22d40",
  "Objective-C": "#438eff",
  R: "#198CE7",
  SQL: "#e38c00",
  TSQL: "#e38c00",
  PLpgSQL: "#336790",
  Batchfile: "#C1F12E",
  Procfile: "#3B2F63",
};

export function languageColor(name: string): string {
  if (COLORS[name]) return COLORS[name];
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 55% 50%)`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
