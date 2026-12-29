# Mandatory fields per process

What every create / submit form now refuses to save without, on BOTH sides (8 Dec 2026):
- **Frontend:** the field shows a red asterisk before you start, the submit button stays disabled while it is empty, the
  form lists what is still needed ("Still needed: …"), and an emptied field shows its own message.
- **Backend:** the request is refused with HTTP 400 and a plain message ("Customer is required.", "Line 1: Quantity is
  required.", or a specific sentence for conditional rules). Text made only of spaces counts as empty.

A field is mandatory here only when the system already needed it: the API's own validation, a database rule that refused the
step without it (these used to come back as raw database errors), or one of the examples in the request (inward channel,
line item + qty + price, return reason, POD received-by + date, GRN decision). Everything else was left optional.
**Section "Decisions for Brightech" at the end lists every field where "is it mandatory?" is a business call: none of those
is enforced. Tick the ones you want and they will be switched on.**

Legend: **Always** = always required. **When …** = required only in that case. "UI" / "API" = only one side can check it
(said why).

---

## 1. Service / repair

| Process | Always | When … | Left optional |
|---|---|---|---|
| Inward receipt (JIN) | Customer, Received at, Channel, Customer DC no. | DC no. not needed when "No DC (exception)" is chosen (new choice: the DB already allowed it, the form had no way to say so) · Priority reason when URGENT / CRITICAL · **Docket / AWB no. when the channel is COURIER (client feedback P1, 14 Dec 2026)** | DC date, declared qty, courier company, notes, why-no-DC |
| Add equipment group | Equipment (assembly), Quantity received (≥ 1) | | Customer DC line |
| Expand group into units | Store location, Custodian | | |
| Unit photo / verify | Photo file + name; at least one photo before verify | | Serial, make, model, fault, condition, accessories |
| Assign engineer | Engineer | Reassignment reason when the job already has an engineer (spaces-only now refused) | |
| Repeat link (API only) | Original job, Return reason | | |
| Custody acknowledgement | — | | Condition note |
| Inspection / repair pause | Pause reason (category, or typed reason for "Other") | | |
| Inspection report submit | What did you find?, Outcome, ≥ 1 photo | "What changed in this version?" on every version after the first (DB rule, now checked first) | |
| Inspection review (Purchase) | Decision | Comment when RETURNING the report (not for Accept) | |
| Material request | Priority | "Why by then?" when a needed-by date is set | |
| Material request line | Part, Quantity > 0 | "Why this make / part?" when a preferred make or part number is given | Technical note |
| Material change request | Why?, the change; review: Decision | | Review comment |
| Masters item / assembly (Stock › Items / Assemblies › New, PURCHASE) / BOM line (API) | Class (CC / SS / TT), standard name, record type, UOM, use case, stock flag (item); type, core function, BOM status, repairable, saleable (assembly); duplicate review note (assembly only: optional on items since 28 Dec 2026, B-140); BOM qty > 0 | "This is a different item" when a live record has the same name | Code (issued by the server since 036), short description, HSN code (4-8 digits when given) |
| Stock check | Material request | | |
| RFQ | ≥ 1 line; per line: shortage source, technical specification | Preference reason when a preferred make is given | Needed-by, notes |
| Supplier invite | Supplier name | | Contact |
| Supplier offer | Supplier, ≥ 1 line; per line: unit price, quantity | | Make, part no., discount, freight, tax, delivery days, valid until |
| Mark offer valid / invalid | Valid / invalid | (UI asks for a reason on INVALID — see decisions) | |
| Customer quote create / revise | ≥ 1 line; per line: description, qty > 0, unit, unit price · Revision reason (revise) | Higher-discount reason + approver when the discount is above the limit · Inspection-fee agreement ref when a fee > 0 (API; the form has no fee field) | Tax, freight, valid until |
| Release quote to Sales | Sales person | | |
| Customer response (Sales) | Response | | Channel, contact (see decisions) |
| Customer authority | Authority type | Customer order ref for PO / Job Order · Email sender + received at for email authority (form used to say "optional": DB refused) | Payment terms, notes |
| Order allocation / authorise / stock recheck / reservation | Order, quote revision, amount > 0 · allocation · material request · recheck line + qty | | Notes |
| Supplier PO | ≥ 1 offer line | | Currency, terms, all acknowledgement / shipment fields (see decisions) |
| GRN create (Stores) | ≥ 1 line with received qty > 0 (the API never checked the lines before: fixed) | | Notes |
| GRN line post (decision) | Accept, Reject, Hold quantities, and at least one above 0 (all-zero posts were accepted before) | | (hold / reject reason: see decisions) |
| Material issue / consume / return / verify | Reservation; quantity; verify decision | | Return reason (see decisions) |
| Repair report | Work performed | | Root cause, parts replaced |
| Test result | Procedure, PASS / FAIL | | Observations (see decisions) |
| Failure review (Purchase) | Decision, Decision comment | | |
| Dispatch batch / DC (API only, no UI) | Carrier, destination address, jobs | | Carrier reference |
| POD, repair (API only) | Received by, Received at | | POD document, remarks (see decisions) |
| Repair invoice / payment / allocation (API only) | Jobs; customer, amount, received on, mode; invoice + amount | | Credit days, reference, remarks |
| Credit note (API only) | Reason code, reason | Failed job for WARRANTY_FAILURE | |
| Waiver (API only) | Reason | | |

## 2. Sales & supply

| Process | Always | When … | Left optional |
|---|---|---|---|
| Enquiry | Customer, Channel, Enquiry details, ≥ 1 line; per line: Description, Qty > 0, UoM | | Catalogue item, condition, notes, evidence |
| Cancel enquiry | Reason | | |
| Start quote / new revision | Enquiry, Valid until · Reason (revision) | | Payment / delivery / warranty / tax terms |
| Quote line | Item, Condition, Qty > 0, Unit price (0 allowed) | | Make, part no., spec, warranty, list price |
| Send quote | Channel, Recipient | | Document, notes |
| Customer response | Response | | Evidence, notes |
| Draft sales order | Quote revision, ≥ 1 line with accepted qty > 0 | | Customer order reference (see decisions) |
| Authorisation evidence | Source, Dated, Evidence upload | Reference for a customer PO · Sender email for email authorisation | Reference for an order confirmation |
| Verify order | Authorisation | | |
| Payment terms | Advance kind, Accepted terms evidence | Advance amount unless "not required" · Percent when PERCENTAGE (an amount with "not required" or a percent with another kind is now refused) | |
| Confirm advance (Finance) | Receipt, Finance confirmation reference | | |
| Reserve stock | Qty > 0 (defaults to pending) | | |
| Sourcing + sales PO | Qty, Supplier, unit price, rank, offer evidence, comparison evidence · PO: ≥ 1 authorisation | MD approver, date, evidence when rank > 1 | Supplier master link |
| Outward create | Customer / order, ≥ 1 reservation, Dispatch mode, Recipient, Destination address | Carrier for COURIER · Mode details for OTHER | Tracking reference |
| Pick / packing / tracking | Pick checks · packing kind + file · tracking status + when | Serial numbers for serial-tracked items (DB only: the screen can't tell which items are serial-tracked) | |
| POD (product) | Status on ≥ 1 line | DELIVERED: delivered qty > 0, Received by, Delivered at, POD document (form treated these as optional; DB refused) · FAILED / DAMAGED: remarks, delivered qty 0 | |
| Change request / decision | Change kind, Reason · Decision | | Line, evidence, impact, decision note (see decisions) |
| Closure | Closure reason | | |
| Product invoice | Sales order (+ line + qty) — no typed input | | |

## 3. Returns

| Process | Always | When … | Left optional |
|---|---|---|---|
| Register customer return | Original sales order, Return type, Received via, Complaint summary, ≥ 1 line; per line: Return qty (≤ delivered), Reason | | Serial, request evidence (see decisions) |
| Authorise / reject / hold, cancel, close, close remainder | Decision, Reason | | |
| Custody exception (API only) | Receiving company, custody evidence | | |
| Record receipt | ≥ 1 line with received qty > 0, Condition | | Serial, accessories, discrepancy, notes |
| Receipt photo / evidence | Kind, File | Receipt line for a receipt photo | |
| Engineer inspection | Outcome, Observed fault | | Photo |
| Disposition | Disposition, Qty > 0, Reason | Return-to-customer reference for REJECT | |
| Issue credit note | — | | Note |
| Customer refund (Finance) | Amount > 0, Payment mode, Bank / UTR reference, Refunded on | | (payment mode as a fixed list: see decisions) |
| Customer communication | Kind, Channel, Recipient, Summary | | Evidence |
| Advance replacement | Qty, Explanation, Commercial-risk reference, Customer consent upload · Decision + reason | | |
| Replacement outward | Create: mode, recipient, address · Dispatch: packing photo, handover evidence · Delivery: delivered at, received by, POD | Carrier for COURIER (form said "optional": DB refused) | Tracking reference (see decisions) |
| Link repair job | Repair job | | |
| Register supplier return | Purchase order, Original GRN, Problem description, ≥ 1 line; per line: Qty, Reason, Narrative, source | | |
| Authorise / cancel / dispute / resolve | Decision, reason / description / resolution | | |
| Supplier evidence | Kind, File | Case line for a defect photo · Outward line for a packing photo | |
| Engineer opinion | Opinion, Notes | | Test report |
| Formal claim | Claim evidence | | Claim reference |
| Supplier outward / pack / handover | Mode, ≥ 1 line qty · Part number, qty · Collected by, handover evidence | Tracking / AWB at handover for COURIER (UI + DB: the API body does not carry the mode) | Carrier, serial |
| Supplier acknowledgement | Acknowledged on, Evidence, accepted + rejected + disputed > 0 | Dispute note when disputed qty > 0 | Supplier reference |
| Remedy | Remedy kind, Qty, Reason | Amount > 0 for vendor credit / refund · Amount (0 allowed) for partial settlement | |
| Supplier invoice (Finance) | Invoice no., date, currency, taxable > 0, tax, invoice document | | Paid amount (defaults 0) |
| AP request / AP posting | Supplier invoice, amount > 0 · AP document ref, posted on | Bank reference for a refund posting (UI + DB) | |
| Supplier communication / close / replacement GRN | Kind, channel, summary · reason, review evidence · qty | | |

## 4. Admin, users, settings

| Process | Always | When … | Left optional |
|---|---|---|---|
| Sign in / forgot password | Login ID, Password (marked required; "Sign in" is never disabled so browser autofill can't block it — an empty field is shown on submit) | | |
| Change password | Current (or temporary) password, New password, Confirm | | |
| Admin password reset | — (no input) | | |
| Add holiday | Date, Holiday name (max 150, the column size) | | |
| Working hours / SLA targets | Start + end per working day; SLA priority, amount, unit | | Lunch break (both or neither) |
| Company & tax profile | Legal name, GSTIN, State, Address, Invoice prefix, product GST rate, service SAC (UI; the API keeps "left out = unchanged" but refuses a blank legal name / address) | Bank name + account + IFSC once any bank field is filled · HSN / SAC on every GST rate except the product-sale rate | Bank branch (was required in the UI only; the invoicing check never needed it) |
| Authorisers / policies / sales policy | Each authority row names its kind | | Every role / policy value (empty = "not set", which blocks the step that needs it) |
| Warranty terms | (empty = default 3 months) | | |
| Role binding | Employee, MIS role | | Note (see decisions) |
| Report grant | Employee, Report, Action, Data-owner company (defaults to yours) | | Note (see decisions) |
| Grant approval | Approval kind (fixed buttons) | | |
| BR-09 support case writes (API) | Contact, fault, summaries, findings, decision / goodwill / review / hold / closure / decline reasons, evidence file | | |
| New customer (Sales: Customers › New, or + New customer inside New enquiry) | Customer name, **Mobile (valid 10-digit Indian mobile; client feedback S1, 14 Dec 2026)** | "This is a different customer" when one has the same name · a same-GSTIN or same-phone customer blocks the save | Trade name, contact person, WhatsApp, email, billing address, GSTIN (none = cash bill), state, PAN, credit days (default 30) — formats checked when given (see decisions) |
| New supplier (Purchase: Stock › Suppliers › New; Active at once, no approval since 037) | Legal name, **Mobile (valid 10-digit Indian mobile; client feedback P3, 14 Dec 2026)** | "This is a different supplier" on a same-name match · same GSTIN blocks | Display name, contact, WhatsApp, email, address, GSTIN, state, PAN, material scope, lead time |
| New equipment model (Purchase: Stock › Equipment models › New) | Name, repairable, saleable, Duplicate review note | Confirmation on a same-name match | |
| Approve / reject a customer or equipment model | — | Reason when rejecting / returning | Note when approving |
| HSN code edit (Finance: Masters › HSN codes; Purchase: Stock › HSN codes) | — | 4 to 8 digits when entered | Clearing it is allowed |

---

## Gaps found and fixed (DB rules the forms gave no way to satisfy, or checks that never ran)
1. Inward: a missing customer DC could not be recorded (the DB allows a DC exception). Added "Customer DC: DC received / No DC (exception)".
2. Engineer material request: parts could not be added at all from the app (the add-part sheet was disabled). Rebuilt on the approved-parts catalogue.
3. Supplier GRN create: the API never validated the lines inside the request. Fixed.
4. GRN post: an all-zero accept / reject / hold was accepted. Now refused.
5. Email customer authority: "Received at" was labelled optional, but the DB requires it.
6. Product POD: received-by, delivered-at and POD document were optional in the form, but the DB requires them for DELIVERED.
7. Courier: replacement outward carrier and supplier-return handover tracking were optional in the forms, but the DB requires them.
8. RFQ and material lines: a preferred make with no reason (or an empty string sent for it) hit a raw DB error.
9. GST rate: an empty HSN / SAC on a non-product rate came back as a raw DB error.
10. Dozens of required text fields across every module accepted text made only of spaces. Now refused everywhere.
11. Any remaining DB rule now answers in plain English ("Required for this step: …") instead of the raw constraint text.

## Form ↔ server sweep (29 Dec 2026)

Every write route with a UI caller was read on both sides (DTO + DB rule vs the code that builds the request). No form leaves out
a field the server requires (the customer / supplier duplicate review note is optional on both sides since 28 Dec 2026, B-140;
the "Duplicate review note is required" error came from a deployed API older than that change). Mismatches fixed:
- **Sales outward pick:** the DB refuses a pick of a serial-tracked item without exactly one serial per unit, but no read said
  which items are tracked. `GET /sales-outwards/:id` lines now carry `serial_tracking`; the pick form requires the serials then.
- **Record supplier offer:** the form required a price on EVERY RFQ line; the server takes any subset (at least one line). A line
  left empty is now "not quoted"; at least one priced line is required (repair RFQs and sales-enquiry RFQs).
- **Length caps:** equipment-model name 300 → 250 and external-engineer name 200 → 160 (the server's limits).
- **External engineer edit:** clearing email / skills was silently ignored (blank left out); a blank is now sent as null and clears it.
- **Inspection review:** "Still needed: comment" no longer shows as a missing field when only Accept is intended.

Still different on purpose / flagged (not changed):
- Company & tax settings tab checks every invoicing field (address, GSTIN, prefix, bank as a set) on every save, while the server
  accepts a partial save: CHN can't save bank details alone until its address is entered.
- No UI to set `supplier_writeoff_authority_role`, `cross_company_custody_authority_role`, `canonical_supplier_master_live`
  (PUT /company-config has no caller), and no UI for BR-12 cross-company custody exceptions.

## Mandatory upfront (29 Dec 2026)

Rule: anything a later step (or the Next-step card) refuses without is required at the step that ENTERS it, when the same role owns
it. Each flip below has the asterisk + "Still needed" + disabled submit in the UI and a plain 400 from the server. Values owned by a
different role (or the customer) are NOT forced on the wrong role: they keep the early flag + task + Next-step blocker.

| Step (role) | Field now required | Before | Refused later by | Next-step blocker removed |
|---|---|---|---|---|
| Sales order verify (Purchase) | Payment terms (advance kind + evidence; amount / % per kind), unless already recorded or the company `advance_policy` is NONE | separate step after verify | reservation / sourcing (`br11_assert_advance_cleared`) | RECORD_PAYMENT_TERMS (legacy orders only) |
| Sales outward pick (Purchase) | Packing photo per line (unless one exists) | separate evidence call | dispatch | dispatch "no packing photo" |
| BR-12 return receipt (Purchase) | ≥ 1 condition photo per received line | separate evidence call | receipt verify | ADD_RECEIPT_PHOTO |
| BR-13 supplier return register (Purchase) | ≥ 1 defect photo per physical line (not NOT_RECEIVED) | separate evidence call | authorisation | ADD_DEFECT_PHOTO |
| BR-13 vendor outward pack (Purchase) | Packing photo per line (unless one exists) | separate evidence call | handover | handover "no packing photo" |
| Repair quote create / revise, product quote / revision (Purchase) | Valid-until not in the past (field stays optional on repair quotes) | accepted | authorisation / quote issue (expired quote) | expired quote at entry |

Kept as cross-role flags (not forced): item HSN (Finance), customer acceptance (customer, recorded by Sales), configured approvals
(RMA / supplier-return / write-off / claim roles), engineer opinion on WARRANTY_DEFECT lines (Engineer), invoice trigger / GST config
(admin), repair revision freight / partial authorisation (B-147). Already upfront: GRN line photos, customer state with a GSTIN,
conditional reasons.

## Decisions for Brightech (NOT enforced — tick to switch on)
| # | Process | Field | Question |
|---|---|---|---|
| 1 | Inward | Courier name / AWB | Required when the channel is COURIER? |
| 2 | Inward | Why no DC | Required when "No DC (exception)" is chosen? |
| 3 | Unit verify | Serial number, reported fault | Required before a Job ID is created? |
| 4 | Material change request | Review comment | Required when Purchase REJECTS? |
| 5 | Supplier offer | Reason | Required when an offer is marked INVALID? (the screen already asks for it; the API does not) |
| 6 | Repair quote response | Channel, customer contact | Must every response record how it came in and who answered? |
| 7 | Supplier PO | Acknowledgement supplier ref / expected date; shipment carrier / AWB | Required? |
| 8 | GRN post | Hold / reject reason | Required (no field exists yet)? Must a post allocate the whole received qty? |
| 9 | Engineer material return | Return reason; note on a REJECTED return | Required? |
| 10 | Test result | Observations | Required on a FAIL? |
| 11 | Repair POD | Signed POD document | Required? |
| 12 | Sales order | Customer order reference | Required on the order (today it is captured with the authorisation evidence)? |
| 13 | Sales change request | Technical + customer evidence | Required when raising a SUBSTITUTION (approval refuses without both and they can't be added later)? |
| 14 | Sales change request | Decision note | Required for REJECTED? |
| 15 | Customer return | Customer's request evidence (email / chat) | Required at registration? |
| 16 | Replacement outward | Tracking reference | Required for COURIER? |
| 17 | Customer refund | Payment mode | Fixed list instead of free text? |
| 18 | Role binding / report grant | Justification note (and expiry) | Required? (already open in CLAUDE.md §4g) |
| 19 | Company profile | GSTIN / state / address | May a company with no GST registration save its profile? (UI requires them; API only blocks invoicing) |
| 20 | New customer | WhatsApp / email, billing address, state (mobile: DECIDED 14 Dec 2026, now required) | Required at creation? (name + duplicate note + mobile are; an invoice later needs the address on the print, a tax invoice needs GSTIN + state) |
| 21 | New supplier | GSTIN, contact, address, material scope | Required at creation (BR-01C lists them; nothing downstream needs them today)? |
| 22 | New item | HSN code | Required before approval (product invoices refuse an item without one)? |

## Where it lives
- Backend: `src/common/validation/` (`IsNotBlank`, the 400 message factory, the DB-error translator) + each module's DTO.
  Tests: `test/mandatory-{service-intake,service-repair,sales-supply,returns,admin}.e2e-spec.ts`.
- Frontend: `src/ui/forms/required.tsx` (`useRequired`, `MissingFields`, `RequiredLabel`), `required` on every kit field,
  `Drawer missing=`. Test: `e2e/mandatory.spec.ts` (forms that open from a list page).
