/**
 * Plain-English name of a request field for messages users see: receipt_channel -> "Receipt channel",
 * customer_id -> "Customer", pod_uri -> "POD document", lines.0.quantity -> "Line 1: Quantity".
 */
const ACRONYMS = new Set(['pod', 'grn', 'po', 'dc', 'awb', 'gst', 'gstin', 'hsn', 'sac', 'uom', 'jin', 'rma', 'ap', 'md', 'ifsc', 'sla', 'id', 'cn', 'so', 'lr', 'pan']);

export function fieldLabel(name: string): string {
  let n = name.replace(/_id$/, '').replace(/_ids$/, 's').replace(/_paise$/, '').replace(/document_uri$/, 'document').replace(/_uri$/, '_document'); // document_uri -> "Document"
  const words = n.split('_').filter(Boolean).map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w === 'whatsapp' ? 'WhatsApp' : w));
  if (!words.length) return name;
  const s = words.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "lines.0.quantity" -> "Line 1: Quantity"; "quantity" -> "Quantity". */
export function pathLabel(path: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    const next = path[i + 1];
    if (next !== undefined && /^\d+$/.test(next)) {
      const singular = fieldLabel(p).replace(/s$/, '');
      parts.push(`${singular} ${Number(next) + 1}`);
      i++;
    } else if (!/^\d+$/.test(p)) {
      parts.push(fieldLabel(p));
    }
  }
  return parts.join(': ');
}
