// Kategorier i en typisk svensk butiksordning (startläge innan appen lärt sig butiken).
// Samma nycklar används i public/catalog.js.
export const CATEGORIES = [
  { key: 'frukt', label: 'Frukt & grönt', icon: '🥦' },
  { key: 'brod', label: 'Bröd & bageri', icon: '🍞' },
  { key: 'chark', label: 'Kött & chark', icon: '🥩' },
  { key: 'fagel', label: 'Fågel', icon: '🍗' },
  { key: 'fisk', label: 'Fisk & skaldjur', icon: '🐟' },
  { key: 'mejeri', label: 'Mejeri & ägg', icon: '🥛' },
  { key: 'ost', label: 'Ost', icon: '🧀' },
  { key: 'fardig', label: 'Färdigmat', icon: '🥡' },
  { key: 'skafferi', label: 'Pasta, ris & mjöl', icon: '🍝' },
  { key: 'konserv', label: 'Konserver & buljong', icon: '🥫' },
  { key: 'kryddor', label: 'Kryddor, såser & oljor', icon: '🧂' },
  { key: 'frukost', label: 'Frukost & pålägg', icon: '🥣' },
  { key: 'bak', label: 'Bakning', icon: '🧁' },
  { key: 'kaffe', label: 'Kaffe & te', icon: '☕' },
  { key: 'dryck', label: 'Dryck', icon: '🧃' },
  { key: 'snacks', label: 'Snacks & godis', icon: '🍫' },
  { key: 'frys', label: 'Fryst', icon: '🧊' },
  { key: 'barn', label: 'Barn', icon: '🍼' },
  { key: 'hygien', label: 'Hygien & apotek', icon: '🧴' },
  { key: 'hushall', label: 'Hushåll & städ', icon: '🧽' },
  { key: 'djur', label: 'Djur', icon: '🐾' },
  { key: 'ovrigt', label: 'Övrigt', icon: '🛒' },
];

export const DEFAULT_ORDER = CATEGORIES.map((c) => c.key);
