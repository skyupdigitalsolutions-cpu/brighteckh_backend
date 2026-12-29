// Shared shapes for GET /next-step/:kind/:id. See CLAUDE.md §4z.
import { ApiProperty } from '@nestjs/swagger';

export const NEXT_STEP_KINDS = [
  'SALES_ENQUIRY', 'SALES_QUOTE', 'SALES_ORDER', 'JOB', 'RETURN_CASE', 'SUPPLIER_RETURN', 'SUPPORT_CASE',
] as const;
export type NextStepKind = typeof NEXT_STEP_KINDS[number];

export type ActRole = 'PURCHASE' | 'SALES' | 'FINANCE' | 'STORES_QUALITY' | 'ENGINEER' | 'MANAGEMENT' | 'SYSTEM_ADMIN';

export const ROLE_LABEL: Record<ActRole, string> = {
  PURCHASE: 'Purchase', SALES: 'Sales', FINANCE: 'Finance', STORES_QUALITY: 'Stores', ENGINEER: 'Engineer',
  MANAGEMENT: 'Management', SYSTEM_ADMIN: 'System admin',
};

/** The UI route prefix of each role (the href of a task is always on the doing role's screens). */
export const ROLE_PREFIX: Record<ActRole, string> = {
  PURCHASE: '/p', SALES: '/s', FINANCE: '/f', STORES_QUALITY: '/st', ENGINEER: '', MANAGEMENT: '/mg', SYSTEM_ADMIN: '/a',
};

export class NextStepBlocker {
  @ApiProperty({ description: 'Why the step cannot be done yet, in plain English.' }) reason!: string;
  @ApiProperty({ description: 'Exactly what unblocks it.' }) fix!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Role that does the fix (null = outside the system, e.g. the customer).' }) fix_role!: ActRole | null;
  @ApiProperty({ type: String, nullable: true }) fix_role_label!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Action key the page can bind to a drawer.' }) fix_key!: string | null;
  @ApiProperty({ type: String, nullable: true }) fix_label!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Screen of the fixing role where the fix is done.' }) fix_href!: string | null;
  @ApiProperty({ description: 'The caller has the fixing role.' }) viewer_can_fix!: boolean;
}

export class NextStepTask {
  @ApiProperty({ description: 'Stable action key (e.g. RECORD_PAYMENT_TERMS); a page binds it to its own drawer.' }) key!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ type: String, nullable: true }) detail!: string | null;
  @ApiProperty() role!: ActRole;
  @ApiProperty() role_label!: string;
  @ApiProperty({ description: 'Button text.' }) label!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Screen of the doing role where the step is done.' }) href!: string | null;
  @ApiProperty({ description: 'The caller has the doing role.' }) viewer_can_act!: boolean;
  @ApiProperty({ type: NextStepBlocker, nullable: true }) blocker!: NextStepBlocker | null;
  @ApiProperty({ type: NextStepBlocker, nullable: true, description: 'The step CAN be done now, but a later step will be refused because of it '
    + '(e.g. authorising a partly accepted quote: the invoice will be refused). Same shape as a blocker; never disables the step.' })
  warning!: NextStepBlocker | null;
}

export class NextStepStage {
  @ApiProperty() key!: string;
  @ApiProperty() label!: string;
  @ApiProperty({ enum: ['done', 'current', 'pending', 'blocked', 'skipped'] }) state!: 'done' | 'current' | 'pending' | 'blocked' | 'skipped';
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
}

export class NextStepContinue {
  @ApiProperty({ enum: NEXT_STEP_KINDS }) kind!: NextStepKind;
  @ApiProperty() id!: string;
  @ApiProperty({ description: 'Record number to show on the link.' }) label!: string;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' }, description: 'Role code -> that role\'s screen for the record.' })
  href_by_role!: Record<string, string>;
}

export class NextStepResponse {
  @ApiProperty({ enum: NEXT_STEP_KINDS }) kind!: NextStepKind;
  @ApiProperty() id!: string;
  @ApiProperty({ type: String, nullable: true }) record_number!: string | null;
  @ApiProperty() status!: string;
  @ApiProperty({ description: 'Nothing left to do on this record (closed / cancelled / handed on).' }) done!: boolean;
  @ApiProperty({ description: 'Headline: the primary task title, or the finish text when done.' }) title!: string;
  @ApiProperty({ type: String, nullable: true }) detail!: string | null;
  @ApiProperty({ type: NextStepTask, nullable: true, description: 'The next thing to do (first open step).' }) primary!: NextStepTask | null;
  @ApiProperty({ type: [NextStepTask], description: 'Other steps open at the same time (often another role).' }) also!: NextStepTask[];
  @ApiProperty({ type: [NextStepStage] }) steps!: NextStepStage[];
  @ApiProperty({ type: NextStepContinue, nullable: true, description: 'Where the flow continues (e.g. the order made from a quote).' })
  continues_at!: NextStepContinue | null;
}

// ---------------------------------------------------------------- builder helpers
export type BlockerIn = { reason: string; fix: string; fix_role?: ActRole | null; fix_key?: string | null; fix_label?: string | null; fix_href?: string | null };
export type TaskIn = {
  key: string; title: string; detail?: string | null; role: ActRole; label: string; href?: string | null; blocker?: BlockerIn | null;
  /** Doable now, but a later step will be refused because of it (shown, never disables the step). */
  warning?: BlockerIn | null;
  /** Only this employee can act (e.g. the engineer holding the job, the Sales person a quote was released to). */
  only_employee_id?: string | null;
};

/** `viewer` = the caller's role, or { role, id } when a task can be limited to one employee. */
export function task(viewer: string | { role: string; id: string }, t: TaskIn): NextStepTask {
  const b = t.blocker;
  const role = typeof viewer === 'string' ? viewer : viewer.role;
  const id = typeof viewer === 'string' ? null : viewer.id;
  const isEmployee = !t.only_employee_id || t.only_employee_id === id;
  const shape = (x: BlockerIn): NextStepBlocker => ({
    reason: x.reason, fix: x.fix, fix_role: x.fix_role ?? null, fix_role_label: x.fix_role ? ROLE_LABEL[x.fix_role] : null,
    fix_key: x.fix_key ?? null, fix_label: x.fix_label ?? null, fix_href: x.fix_href ?? null,
    viewer_can_fix: !!x.fix_role && role === x.fix_role,
  });
  return {
    key: t.key, title: t.title, detail: t.detail ?? null, role: t.role, role_label: ROLE_LABEL[t.role], label: t.label,
    href: t.href ?? null, viewer_can_act: role === t.role && isEmployee && !b,
    blocker: b ? shape(b) : null,
    warning: t.warning ? shape(t.warning) : null,
  };
}

/** Steps from ordered (key, label, done?, skipped?) with the first not-done one current (or blocked). */
export function stages(rows: { key: string; label: string; done: boolean; skipped?: boolean; note?: string | null; blocked?: boolean }[], blocked: boolean, finished = false): NextStepStage[] {
  let currentSet = finished;
  return rows.map((r) => {
    if (r.skipped) return { key: r.key, label: r.label, state: 'skipped' as const, note: r.note ?? 'Not needed' };
    if (r.done) return { key: r.key, label: r.label, state: 'done' as const, note: r.note ?? null };
    // a later stage already known to be refused (e.g. invoice of a partly accepted quote) shows blocked ahead of time
    if (r.blocked) {
      if (!currentSet) currentSet = true;
      return { key: r.key, label: r.label, state: 'blocked' as const, note: r.note ?? null };
    }
    if (!currentSet) { currentSet = true; return { key: r.key, label: r.label, state: blocked ? 'blocked' as const : 'current' as const, note: r.note ?? null }; }
    return { key: r.key, label: r.label, state: 'pending' as const, note: r.note ?? null };
  });
}

export function respond(base: { kind: NextStepKind; id: string; record_number: string | null; status: string },
  tasks: NextStepTask[], steps: NextStepStage[], finish: { title: string; detail?: string | null } | null,
  continuesAt: NextStepResponse['continues_at'] = null): NextStepResponse {
  const [primary, ...also] = tasks;
  if (!primary) {
    return { ...base, done: !!finish, title: finish?.title ?? 'Nothing to do right now', detail: finish?.detail ?? null, primary: null, also: [], steps, continues_at: continuesAt };
  }
  return { ...base, done: false, title: primary.title, detail: primary.detail, primary, also, steps, continues_at: continuesAt };
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
