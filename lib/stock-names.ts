/** Nomes curtos e busca tolerante de peças (puro, coberto por scripts/test-stock.ts). */

export const plain = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

const FILLER = new Set(["pia", "agua", "benta", "imagem", "decoracao", "decorativa", "religiosa", "religioso", "catolica", "catolico", "luxo", "altar", "oratorio", "premium", "enfeite", "casa",
  "batizado", "crisma", "resplendor", "personalizada", "personalizadas", "escultura", "recipiente", "igreja", "casamento", "cm", "para", "protecao", "lar", "geek", "gamer"]);
const JOINERS = new Set(["de", "da", "do", "das", "dos", "com", "e", "a", "o", "para", "em"]);

const SAINTS = new Set(["nossa", "senhora", "sagrada", "familia", "sagrado", "coracao", "sao", "santa", "santo", "jose", "menino", "jesus", "aparecida", "fatima", "arcanjo", "miguel", "jorge", "rita"]);
/** Anúncio com vários santos: quem diz qual é a imagem é a variação, não o título. */
const variantNamesSaint = (variant: string) => plain(variant).split(/[^a-z]+/).some((word) => SAINTS.has(word));

/** "Nossa Senhora Pia Água Benta Imagem De Parede Altar... · 15Cm" vira "Nossa Senhora Parede 15 cm". */
export function nickname(name: string) {
  const [product, variant = ""] = name.split(" · ");
  const protectedName = product.replace(/porta\s+[áa]gua\s+benta/i, "PortaÁguaBenta");
  const bySaint = variantNamesSaint(variant);
  const words: string[] = [];
  for (const word of protectedName.split(/[\s|–—-]+/)) {
    const key = plain(word);
    if (!key || FILLER.has(key) || /^\d+(cm)?$/.test(key) || (bySaint && SAINTS.has(key))) continue;
    if (JOINERS.has(key) && (!words.length || JOINERS.has(plain(words[words.length - 1])))) continue;
    if ([...words, word].join(" ").length > 42) break;
    words.push(word);
  }
  while (words.length && JOINERS.has(plain(words[words.length - 1]))) words.pop();
  const short = (words.join(" ") || product.slice(0, 42)).replace("PortaÁguaBenta", "Porta Água Benta").replace(/\bDe\b/g, "de");
  const detail = variant.replace(/\s*,\s*/g, ", ").replace(/(\d+)\s*c?m\b/i, "$1 cm").trim();
  if (bySaint) return `${detail.replace(/, (\d+ cm)$/, " $1")} (${short})`;
  return !detail || plain(detail) === "padrao" ? short : `${short} ${detail}`;
}

const IGNORED = new Set([...JOINERS, "cm", "peca", "pecas", "um", "uma", "mais", "pronta", "prontas", "anuncio", "tamanho", "unidade", "unidades"]);
/** Tamanho falado: a transcrição pode escrever "vinte e cinco centímetros". */
const SPOKEN: [RegExp, string][] = [[/\bvinte e cinco\b/g, "25"], [/\btrinta e cinco\b/g, "35"], [/\bvinte\b/g, "20"], [/\bquinze\b/g, "15"], [/\bdez\b/g, "10"], [/\bonze\b/g, "11"], [/\bdezesseis\b/g, "16"], [/\bdezoito\b/g, "18"], [/\btrinta\b/g, "30"], [/\bcentimetros?\b/g, "cm"]];
const spoken = (value: string) => SPOKEN.reduce((text, [pattern, digits]) => text.replace(pattern, digits), value);

const tokens = (value: string) => spoken(plain(value)).replace(/(\d+)\s*c?m\b/g, "$1").split(/[^a-z0-9]+/).filter((word) => word && !IGNORED.has(word));

/** Mesma expressão escrita de outro jeito precisa dar a mesma chave. */
export const termKey = (value: string) => [...new Set(tokens(value))].sort().join(" ");

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** Aceita começo de palavra, palavra grudada ("senhorabde") e erro de digitação. */
function similar(typed: string, word: string) {
  if (typed === word) return true;
  if (typed.length >= 4 && word.startsWith(typed)) return true;
  if (word.length >= 5 && typed.startsWith(word)) return true;
  if (typed.length < 5 || word.length < 5) return false;
  return distance(typed, word) <= (Math.min(typed.length, word.length) >= 8 ? 2 : 1);
}

/** "nossa senhorabde 15" e "nossa senhora 15" são a mesma expressão; "senhora 15" e "senhora 10" não. */
export function sameTerm(a: string, b: string) {
  const left = termKey(a).split(" ");
  const right = termKey(b).split(" ");
  return left[0] !== "" && left.length === right.length && left.every((word) => right.some((other) => (/^\d+$/.test(word) ? word === other : similar(word, other) || similar(other, word))));
}

type Searchable = { name: string; sizeCm: number | null; sold60: number; open: number; ready: number | null };

export function searchPieces<T extends Searchable>(pieces: T[], query: string | null): T[] {
  const wanted = tokens(query ?? "");
  if (!wanted.length) return pieces.filter((piece) => piece.sold60 || piece.ready || piece.open);
  return pieces.filter((piece) => {
    const [product, variant = ""] = piece.name.split(" · ");
    const bySaint = variantNamesSaint(variant);
    const words = [...tokens(product).filter((word) => !/^\d+$/.test(word) && !(bySaint && SAINTS.has(word))), ...tokens(variant)];
    return wanted.every((typed) => /^\d+$/.test(typed)
      ? (piece.sizeCm === null ? words.includes(typed) : String(piece.sizeCm) === typed)
      : words.some((word) => similar(typed, word)));
  }).sort((a, b) => b.sold60 - a.sold60 || b.open - a.open);
}
