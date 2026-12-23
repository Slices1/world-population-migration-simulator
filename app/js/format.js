const d3 = window.d3;

const si = d3.format(".3~s");

// 68,400,000 -> "68.4 million"; 1,230,000,000 -> "1.23 billion"
export function people(n) {
  if (n == null || Number.isNaN(n)) return "–";
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 1 : 2)} billion`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e8 ? 0 : 1)} million`;
  if (a >= 1e3) return d3.format(",.0f")(n);
  return d3.format(",.0f")(n);
}

// Short axis labels: 1.2B, 340M, 25k
export function short(n) {
  if (n == null) return "";
  return si(n).replace("G", "B").replace("k", "k");
}

export function signedPeople(n) {
  if (n == null || Number.isNaN(n)) return "–";
  return (n > 0 ? "+" : n < 0 ? "−" : "") + people(Math.abs(n));
}

export function percent(x) {
  if (x == null || Number.isNaN(x)) return "–";
  if (Math.abs(x) < 0.0005) return "0%";
  return `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0)}%`;
}

export function value(key, v) {
  if (v == null || Number.isNaN(v)) return "–";
  if (key === "tfr") return v.toFixed(2);
  if (key === "lifeExp") return v.toFixed(1);
  return signedPeople(Math.round(v));
}
