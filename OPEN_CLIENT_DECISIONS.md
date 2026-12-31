# Brightech JMS: Open client decisions

Prepared 7 December 2026 from the current build (backend + web app) and the live staging configuration.

**How to read this.** Each row is one decision Brightech still needs to make. "What the system does now" says how the software behaves until you decide:

- **BLOCKED**: the action is refused until the decision is made.
- **DEFAULT**: the system follows the rule shown. It is in force today and changes once you decide.
- **NOT ENFORCED**: no rule is applied, so anyone with access to the screen can do it.
- **NOT BUILT**: the situation has no path in the system yet.

Codes in brackets (09B-08, P-12, 11C-07…) are the references from your review packs, where one exists.

Contents:

1. Configuration check: live staging versus your confirmed answers
2. Section A: already confirmed and loaded
3. Section B: still open, by module (**108 decisions**)
4. Information we need from you (data, not decisions)

---

## 1. Configuration check: live staging versus your confirmed answers

We compared the live staging settings for Brightech Industrial Automation (BLR) and Brightech Engineering (CHN) with your confirmed answers of 26 November 2026.

| Item | You confirmed | Live: BLR | Live: CHN | Result |
|---|---|---|---|---|
| Maximum discount on a repair quote before an approver is needed | 5% | 5% | 5% | ✅ Matches. ⚠ The **quote screen's help text still says "Above 10%"**, but the system enforces 5%. This is a display error we will fix. |
| Customer return window | 15 days | 15 | 15 | ✅ |
| Supplier return window | 15–20 days | 15–20 | 15–20 | ✅ (stored; see B-74) |
| Return freight paid by | Customer | Customer | Customer | ✅ |
| Quote follow-up | 5 days | 5 | 5 | ✅ (stored; no reminder yet, see B-34) |
| Customer return (RMA) approver | Purchase | Purchase | Purchase | ✅ |
| Supplier return approver | Purchase | Purchase | Purchase | ✅ |
| Supplier refund / payables officer | Finance | Finance | Finance | ✅ |
| KPI sign-off | Management | Management | Management | ✅ |
| Warranty claim decision / goodwill approval | Purchase / Purchase | Purchase / Purchase | Purchase / Purchase | ✅ |
| Refund-or-replacement review / replacement approval | Finance / Sales | Finance / Sales | Finance / Sales | ✅ |
| Financial report access approver | MD (Management) | Management | Management | ✅ (see B-59) |
| Product-sales invoice raised at | Dispatch | Dispatch | **not set** | ⚠ CHN: product invoicing and sales-order closure are **BLOCKED**. Loading this needs a CHN System Admin user. |
| Full payment before sales-order closure | No | No | **not set** | ⚠ CHN: as above |
| Blanket advance on sales orders | None | None | **not set** | ⚠ CHN: as above |
| GST on product sales | 18% (9 + 9 / 18), HSN per item | ✅ | ✅ (shared) | ✅ But most items have no HSN code, so their product invoices are refused (see section 4). Missing HSN is now flagged from the quote on (B-146). |
| GST on repair services | SAC 998732 @ 18% | ✅ | ✅ (shared) | ✅ |
| Company GSTIN, registered address and bank details on invoices | Real company details | **Test placeholders** (dummy GSTIN, "IT staging address", "IT Staging Bank") | GSTIN 33CVKPP7269M2ZP ✅; address and bank **empty** | ⚠ BLR invoices print placeholder details; CHN invoicing is **BLOCKED**. Our automated tests fill in placeholders whenever the GSTIN is empty. We need the real values (section 4). |
| Working hours | Mon–Fri 09:30–18:30, Sat 09:30–16:00, lunch 13:30–14:15 | ✅ | ✅ | ✅ |
| Holidays | Added as announced | **none loaded** | **none loaded** | ⚠ SLA clocks treat every Mon–Sat as a working day (section 4) |
| Warranty period per equipment model | Varies by product | **0 of 350 models set** | (shared) | ⚠ Every model uses the 3-month default (section 4) |

**Confirmed values were wiped once before:** an earlier test run erased BLR's confirmed settings. They were reloaded on 6 December 2026, and the tests were changed so this cannot happen again. Today every confirmed value is in place on BLR. The differences above are the only ones.

---

## 2. Section A: already confirmed and loaded

These are your answers. They are in force, and a System Admin can change each one from Admin Settings.

| Area | Decision in force |
|---|---|
| Companies | BLR = Brightech Industrial Automation Pvt Ltd (prefix BIAPL, Karnataka 29); CHN = Brightech Engineering (prefix BE, GSTIN 33CVKPP7269M2ZP, Tamil Nadu 33) |
| Document numbering | Invoices `BIAPL/496/26-27`, delivery challans `417/BIAPL/NA/2026-27`, credit notes `CN/BIAPL/12/26-27`, cash bills `CB/BIAPL/…`; per company, per financial year (Apr–Mar), assigned by the system |
| Repair dispatch | Purchase creates dispatch batches, job-work delivery challans and proof of delivery. One customer per batch. |
| Repair invoicing | Finance only; raised at or after dispatch, not payment-first. One invoice per dispatch batch. Lines come from the customer-accepted quote and Finance cannot change amounts. Due date = invoice date + the customer's credit days (default 30). Three print copies. |
| Masters before invoicing | Quotes are allowed on pending customers / equipment models; an invoice needs both approved |
| Customer authority | Customer PO, or job order, or verified email |
| GST | Same state = CGST 9% + SGST 9%, otherwise IGST 18%; worked out per line, rounded to the paisa |
| Customers without GSTIN | Receive a non-GST cash bill, not a tax invoice (but see B-10) |
| Payments | Finance records receipts and allocates them (part payments allowed); a fully paid invoice closes its jobs |
| Credit notes | Finance raises and approves; full cancellation for warranty failure (within the warranty period from proof of delivery) or invoice correction |
| No-charge closure (waiver) | Sales only |
| Warranty | Set per equipment model (1–120 months), default 3 months from proof of delivery |
| Repair quote pricing | No formula: Purchase picks any supplier quote as reference and types the customer price. Supplier cost is hidden from the customer. One RFQ per job. **Changed 31 Dec 2026 (client feedback):** the customer quote presents what the customer asked for (the repair of the reported fault), priced; the engineer's parts list stays internal to Purchase (it replaces the earlier "full component breakup is shown"). |
| Repair quote discount | More than **5%** below the authorised price needs a named approver and a reason |
| Material requests | No approval step: the engineer's request goes straight to Purchase. Editable for 1 working hour or until Purchase starts processing. |
| Test-start targets | Critical 2 working hours, Urgent 4 working hours, Normal 1 working day |
| Supplier PO "received" | A PO is marked received once every line's quantity has been posted |
| After-sales approvers | Claim decision = Purchase, goodwill = Purchase, refund / replacement review = Finance, replacement approval = Sales |
| Management reports | Financial-report access approved by Management (MD). Ageing buckets: not due / 0–15 / 16–30 / 31–60 / 60+ days past due. |
| Product sales (BLR) | Invoice raised at dispatch; full payment not needed to close an order; no blanket advance (an order's own terms still apply) |
| Customer returns (RMA) | Sales registers, Purchase approves (never the same person); 15-day window from proof of delivery; freight paid by the customer |
| Supplier master | Purchase adds suppliers; a saved supplier is Active at once, with no approval step (decided 8 Dec 2026, was B-87) |
| Supplier returns | Purchase registers, a different Purchase user approves; Finance records supplier credits / refunds; window 15–20 days |
| KPI sign-off | Management |
| Working calendar | Mon–Sat; Mon–Fri 09:30–18:30, Sat 09:30–16:00, lunch 13:30–14:15 excluded |

---

## 3. Section B: still open (162 decisions)

### Repair quotes and pricing

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-1 | What makes up a quote's total | G-D-2 | Purchase → job → Quote; Sales quote preview; Finance → invoice | **BLOCKED** for invoicing: a quote revision with a freight charge or inspection fee cannot be invoiced. Screens show the pre-tax value without a grand total. | Do freight and the inspection fee go on the invoice? Are they taxed, and at what rate? |
| B-2 | Invoicing a partly accepted quote | G-D-2 | Finance → repair invoice | **BLOCKED**: an approval for less than the full quote value cannot be invoiced | How is a partly accepted quote billed: accepted lines only, or a re-issued quote? |
| B-3 | Who may approve a discount above 5% | G-D-4 | Purchase → Quote → Revise | **NOT ENFORCED**: any active employee can be named as the approver | Which role (or named person) may approve a larger discount? Is there an upper limit? |
| B-4 | Margin rule | G-D-3, P10 | Purchase quote builder; Management "Job profitability" report | **NOT BUILT**: no margin is calculated on quotes. The report shows a provisional margin marked "unverified" (excludes labour, stock issued and freight). | How is margin calculated? Is there a minimum margin? |
| B-5 | Discount / margin bands on product sales | 11A-05, G22 | Sales & Supply → quote | **NOT ENFORCED**: no band warning; the repair 5% rule does not apply to product sales | Do product sales have discount or margin limits? Who approves exceptions? |
| B-6 | Supplier PO approval limits | DOFA | Purchase → Purchase orders → Release | **NOT ENFORCED**: any Purchase user can release a PO of any value | Value limits per role, and who approves above them |
| B-7 | Choosing a supplier offer other than the cheapest | G23 | Purchase → sourcing (repair and sales) | **DEFAULT**: needs an approver name, a date and an evidence file; anyone can be named as the MD approver | Must the approver be the MD (or a named role)? Is uploaded evidence enough, or should the MD approve inside the app? |
| ~~B-8~~ | ~~GST rate for spare parts on repair invoices~~ | — | Finance → repair invoice | **DECIDED 31 Dec 2026** (client): service / repair SAC is ALWAYS 998732, set automatically on every repair invoice line, never asked and never a blocker (migration 061 fixes it in the invoice builder and refuses any other code on a service rate row; Admin › Company & tax shows it locked). Product sales keep the per-item HSN. | — |

### Invoicing, payments and credit notes

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-9 | Customer TDS deductions | — | Finance → payments | **NOT BUILT**: an invoice short-paid by TDS never shows as paid, so its jobs never close automatically | How is TDS recorded: as an allocation, a write-off, or something else? |
| B-10 | Cash bill without GST | — | Finance → invoice for a customer with no GSTIN | **DEFAULT**: a cash bill with no GST added | Confirm with your CA: is a non-GST cash bill correct, or should it be a B2C tax invoice with GST and no buyer GSTIN? |
| B-11 | Money left over after a full credit note | — | Finance → credit notes | **DEFAULT**: the reversed amount stays as unused customer credit | Is it refunded, carried forward against future invoices, or both? Who approves? |
| B-12 | Reopening a job after its invoice is cancelled | — | Finance → credit notes | **DEFAULT**: a job closed by payment stays closed; it can be invoiced again | Should cancelling the invoice reopen the job? |
| B-13 | Rounding the invoice total | — | All invoices | **DEFAULT**: exact to the paisa, no round-off | Round to the nearest rupee (with a round-off line) or not? |
| B-14 | Meaning of "NA" in the delivery challan number | — | Delivery challans | **DEFAULT**: "NA" copied literally from your sample (`417/BIAPL/NA/2026-27`) | What should that part of the number be? |
| B-15 | One invoice per dispatch for product sales | — | Finance → product invoice | **DEFAULT**: one product invoice can cover several shipments of the same order | Must product sales also be invoiced one invoice per shipment, as repairs are? |
| B-16 | Product invoice cancellation | G21 | Finance → product invoice | **DEFAULT**: only a full "invoice correction" credit note; no cancel action on the screen | Rules for cancelling or partly crediting a product invoice outside a customer return |

### Inward, jobs and engineering

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-17 | Inward receipt status after registration | — | Purchase → Inward register | **NOT BUILT**: every receipt stays "Registered"; on hold, closed etc. are never set | When does a receipt move to on hold / closed, and who moves it? |
| B-18 | Correcting unit details after a Job ID exists | — | Purchase → Inward → unit | **NOT BUILT**: serial, make, model and fault can be edited only before verification | Can details be corrected after verification? By whom, and with what audit? |
| B-19 | Which Item Master items engineers can request | — | Engineer → material request | **DEFAULT**: approved / active items can be requested; draft / under-review items are "pending"; on-hold / inactive / superseded items cannot be requested | Confirm this mapping |
| B-20 | Part quantities in fractions | — | Engineer → material request | **DEFAULT**: whole numbers only | Do any parts need fractional quantities (cable by the metre, etc.)? Which ones? |
| B-21 | A part that is not in the Item Master | — | Engineer → material request | **DEFAULT**: handled outside the system: the engineer asks Purchase, who adds and approves the item | Is that acceptable, or do engineers need an in-app "request new item"? |
| B-22 | Applying an accepted change to a material request | — | Purchase → Requests | **NOT BUILT**: accepting an engineer's change request records the decision but does not change the parts or quantities | Should acceptance change the request automatically? |
| B-23 | Returned / withdrawn / closed material requests | — | Purchase → Requests | **NOT BUILT**: nothing moves a request to these statuses | When is a request returned, withdrawn or closed, and by whom? |
| B-24 | Who issues material to engineers | — | Purchase → job → Repair / test | **DEFAULT**: Purchase only | Should Stores issue material instead of, or as well as, Purchase? |
| B-25 | Review after repeated test failures | — | Purchase → job → Repair / test | **DEFAULT**: after two failures, every further failure needs its own Purchase review | One review after the second failure, or a review after every failure? |
| B-26 | Stopped repairs (beyond economic repair / return unrepaired / scrap) | — | Purchase → job → Repair / test | **NOT BUILT**: a "stop" decision blocks further work; the unit has no return or scrap path | What happens to a stopped unit (return to customer, scrap, charge)? |
| B-27 | Dispatch with engineer-held material not reconciled | — | Purchase → job → Repair / test | **DEFAULT**: allowed; the outstanding quantity is only recorded | Should handoff be blocked until engineer-held material is consumed or returned? |
| B-28 | New repair report after a failed test | — | Engineer → job | **DEFAULT**: not required | Must the engineer submit a new repair report version after a failure? |
| B-29 | Dispatching a waived (no-charge) unit | — | Sales → waiver; Purchase → dispatch | **NOT BUILT**: a unit closed by waiver without a dispatch release has no delivery challan path | How does a waived unit go back to the customer? |

### Stores, purchase orders and stock

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-30 | Reason for held or rejected goods at GRN | — | Stores → GRN post; Stores → Quarantine | **NOT BUILT**: quantities only; the reason shows "—" | Must Stores record a reason (list or free text)? |
| B-31 | Receiving more than ordered | — | Stores → Receive | **NOT ENFORCED** by the server (the screen caps it) | Is over-receipt allowed? Within what tolerance, and who approves? |
| B-32 | Accepting held stock back into the main store | — | Stores → Quarantine | **NOT BUILT**: held stock leaves quarantine only through a supplier return | Can held stock be released to the main store after inspection? By whom? |
| B-33 | Cancelling and closing a supplier PO | — | Purchase → Orders | **NOT BUILT**: no cancel action; no PO ever becomes "closed" | Who may cancel a PO, and is a reason required? When is a PO closed? |
| B-34 | Quote follow-up reminders | — | Sales → quotes | **NOT BUILT**: the confirmed 5-day follow-up is stored but no reminder is raised; the chase list counts every quote awaiting a reply | Who gets the reminder, and how (on screen, email)? |
| B-35 | Stores access to stock and item screens | — | Purchase → Stock | **DEFAULT**: Purchase and Management only | Should Stores see the stock journal / item master screens? |
| B-36 | Stock adjustments | — | Purchase → Stock journal | **NOT BUILT**: no adjustment document, so no stock correction is possible | Is a stock-adjustment document needed (number, reason, approver)? |
| B-37 | Assigning a new supplier PO's goods to its sales order | — | Stores → GRN | **DEFAULT**: goods for a sales-order PO go to general main-store stock and are not set aside for that order | Should they be reserved for the order automatically? |

### Sales & supply (product sales)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-38 | Who does outward, picking, packing and proof of delivery | — | Sales & Supply → Outward | **DEFAULT**: Purchase only (reservations too) | Should Stores do these steps? |
| B-39 | Which items may be sold | — | Sales & Supply → quote | **DEFAULT**: any approved / active item | Is a "saleable" flag needed on items? |
| B-40 | Starting reservation and sourcing before an advance is confirmed | G17 | Sales & Supply → order | **DEFAULT**: waits until Finance confirms the advance (not just recorded) | Confirm, or allow work to start once the advance is recorded |
| B-41 | Changes to a sales order other than cancellation | P-05 | Sales & Supply → order → change request | **DEFAULT**: price / quantity / substitution changes are recorded as decisions only; a new quote and order are needed. Cancellation is allowed only if nothing has shipped, been invoiced, reserved or ordered. | Which changes may be applied to an existing order, any value limits, and who approves (separate from the requester?) |
| B-42 | Short delivery, failed or damaged delivery | G20, 11C-10 | Sales & Supply → proof of delivery | **NOT BUILT**: such a line never completes, so the order can never close | Re-dispatch, return to stock, or credit note: who decides? |
| B-43 | Re-using one advance receipt across orders; changing agreed payment terms | — | Finance → advances | **DEFAULT**: a receipt can back several orders up to its amount; recorded terms cannot be amended | Confirm advance re-use; how are payment terms amended? |
| B-44 | Transfers between BLR and CHN | 11B-07, P-14 | Sales & Supply | **NOT BUILT** | How are inter-company transfers documented and priced? |
| B-45 | Payment reminder cadence | 11C-08, P-06 | Finance | **NOT BUILT** | Reminder schedule and recipients |
| B-46 | Document number formats | 11A-08 | Enquiry / quote / order / outward / case / RMA / supplier return numbers | **DEFAULT**: our house format, e.g. `SO-BLR-000001` (6 digits); your pack suggested 7 digits | Confirm the formats for SE, SQ, SO, SOUT, ASC, RMA, SRN, VOUT and ROUT |

### After-sales and warranty

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-47 | Response / assessment / resolution targets for support cases | P05, P06 | After-sales → cases | **DEFAULT**: no targets, so no due dates and no breach alerts | Target time for each stage, per priority |
| B-48 | Goodwill scope and cost limits | 09B-08, P02, P03 | After-sales → goodwill | **NOT ENFORCED**: Purchase approves any goodwill with no value limit | Value limits and what goodwill may cover |
| B-49 | Free warranty repairs needing parts | — | After-sales → repeat job | **DEFAULT**: material needs a customer PO / job order / email, which a free repair does not have. The repeat job is closed by a Sales waiver. | How is material authorised for a free warranty repair? |
| B-50 | Shipping a replacement unit | — | After-sales → replacement | **NOT BUILT**: no delivery challan path for a free replacement | How is a replacement shipped (delivery challan series)? |
| B-51 | Refund after the warranty period | — | After-sales → refund review | **BLOCKED**: refunds outside the warranty period are refused | Are out-of-warranty refunds allowed? Under which rule? |
| B-52 | Customer acknowledgement before closing a case | P09, P14 | After-sales → close case | **DEFAULT**: only a sent resolution message is needed | Must the customer confirm before closure? |
| B-53 | Who may hold or cancel a case; cancelling once a unit came back; holding a case and the SLA clock | — | After-sales → case | **DEFAULT**: Purchase only; cancel refused once a returned unit is linked; the clock keeps running while on hold | Should Sales cancel duplicates? Can a case with a returned unit be cancelled? Should "on hold" pause the clock? |
| B-54 | Same person deciding a claim and approving its goodwill / refund | — | After-sales | **NOT ENFORCED**: one person can do both if both roles are theirs | Require two different people? |
| B-55 | Engineers adding case evidence (test records) | — | After-sales → evidence | **DEFAULT**: Sales or Purchase only | Should engineers attach test records? |
| B-56 | Return freight, root-cause escalation, supplier warranty claims | 09B-02, P10, P13 | After-sales | **NOT BUILT** | Who pays return freight on warranty returns? Root-cause escalation threshold and owner. Do you claim from suppliers? |
| B-57 | Freezing the warranty term | — | Warranty checks | **DEFAULT**: the term is read when checked, so changing a model's term changes open warranties | Freeze the term at dispatch / invoice? |
| B-58 | Who maintains warranty terms | — | Admin Settings → Warranty terms | **DEFAULT**: System Admin | System Admin, or the master-data owner (Purchase)? |

### Management reports and access

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-59 | Financial report access: "MD & Accounts" | — | Management reports → access grants | **DEFAULT**: one approver role (Management) | Must both MD and Accounts approve, or either? |
| B-60 | Approver for another company's reports | P07 | Management reports → cross-company grants | **BLOCKED**: no cross-company access can be approved | Who approves BLR staff seeing CHN reports (and the reverse)? |
| B-61 | Approver for customer personal data (name, GSTIN) | — | Management reports | **DEFAULT**: the company's System Admin | Who approves unmasked customer data? |
| B-62 | Which customer fields are personal data; multi-company rule | — | Management reports | **DEFAULT**: name + GSTIN masked; unmasked only if allowed for every company in the report | Confirm the masked fields and the all-companies rule |
| B-63 | Auditor role; Stores and External Coordinator access | — | Management reports | **BLOCKED**: an auditor cannot be set up; Stores / External Coordinator get no report access | Is an auditor role needed? Should Stores / coordinators see any reports? |
| B-64 | Gaps in the permission table | — | Management reports | **BLOCKED**: Management has no procurement, engineer-performance, audit or customer-data access; Finance has no operations access; no inventory-specific access class exists | Fill the gaps in the permission table |
| B-65 | Data retention and masking policy | P07, 10C-08 | Management reports / exports | **DEFAULT**: a minimal set masked on export; no retention rule | Retention period and the full masking policy |
| B-66 | Ageing basis | — | Receivables ageing report | **DEFAULT**: days past the due date | Days past due date, or days since the invoice date? |
| B-67 | KPI alerts, escalation recipients, review cadence | 10C-03/04/05, P11, P12 | Management dashboard | **NOT BUILT** | Which KPIs alert, who receives them, how often reviews happen |
| B-68 | KPI validation | 10C-10, P13 | All management reports | **DEFAULT**: every report is labelled draft | How a KPI is validated before it counts as official |
| B-69 | Review actions and scheduled extracts | 10C-06, 10A-08 | Management reports | **NOT BUILT** | Are recorded review actions / scheduled report extracts needed? |
| B-70 | Access grant expiry and justification | — | Admin → report access | **DEFAULT**: grants never expire; no justification needed | Expiry period and whether a reason is required |

### Customer returns (RMA)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-71 | Approver for goods returned to the other company's site | D03 | Returns → record receipt | **BLOCKED**: a return received by the other company is refused | Who approves cross-company custody, and how is the stock moved between companies? |
| B-72 | Returns outside the 15-day window | 12A-03 | Returns → approve | **BLOCKED**: approval is refused, with no override | Can someone override the window? Who? |
| B-73 | Return exclusions and customer-specific terms | 12A-03, D01 | Returns | **NOT BUILT** | Item exclusions or per-customer return terms? |
| B-74 | Enforcing the supplier return window | 13A-04 | Supplier returns | **NOT ENFORCED**: the 15–20 days is stored only | Enforce it? From which date (GRN, discovery)? Who can override? |
| B-75 | RMA turnaround target and return SLAs | 12C-10, D05, CAL-01 | Returns and supplier returns | **DEFAULT**: no targets ("pending configuration"); the RMA turnaround target is configurable but empty | Targets for customer and supplier returns |
| B-76 | Inspection before every disposition | — | Returns → disposition | **DEFAULT**: required for every disposition | Which dispositions can skip inspection? |
| B-77 | Refurbish / quarantine follow-up; sending rejected goods back | — | Returns → disposition | **NOT BUILT**: refurbish and quarantine end the return; rejected goods go back with a reference only (no delivery challan) | Refurbish and scrap process; is a delivery challan needed for rejected returns? |
| B-78 | Refund versus amount still owed; adjusting credit against invoices | D08 | Finance → refunds | **DEFAULT**: refund up to what the customer paid; no adjustment against open invoices | Should the refund net off what the customer still owes? Allow adjustment instead of refund? |
| B-79 | Replacement with a different price or specification | 12C-03 | Returns → replacement | **DEFAULT**: the same item ships at no charge | How are price / spec differences charged or credited? |

### Supplier returns and supplier payables

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-80 | Supplier Master go-live | MASTER-01 | Supplier returns → formal claim; Finance → supplier credits | **BLOCKED**: formal supplier claims and supplier credit / refund requests are refused; only drafts are allowed | Confirm when the Supplier Master is live and approved |
| B-81 | Supplier write-off / partial settlement approver and limits | AUTH-02 | Supplier returns → partial settlement | **BLOCKED**: partial settlements are refused; there are no value limits on supplier returns | Who approves write-offs / partial settlements, and up to what value? |
| B-82 | Supplier return details | — | Supplier returns | **DEFAULT**: Purchase records acknowledgements and disputes; an engineer opinion is needed only for warranty-defect lines; an alternate product must be the same item; a rejected claim just closes; the supplier's paid amount cannot be amended | Confirm each, or say who else should act and what happens after a rejected claim |

### Master data: customers, suppliers, items (added 8 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| ~~B-86~~ | ~~Who approves a new customer~~ | BR-01 D02 | Customers; Settings › Authorisers › New customer approval | **DEFAULT LOADED 9 Dec 2026** (migration 040): Purchase approves new customers. The System Admin can change it in Settings › Authorisers | Confirm Purchase, or name another role |
| ~~B-87~~ | ~~Who approves a new supplier~~ | BR-01 D03 | Suppliers | **RESOLVED 8 Dec 2026**: no supplier approval. Purchase owns suppliers end to end, so a supplier Purchase saves is Active at once (no pending state, no approver setting) | — |
| B-88 | Same person creates and approves | — | Customers, items (not suppliers: N/A, no supplier approval since B-87) | **NOT ENFORCED**: if the creator's role is also the approver role, they can approve their own record (items: Purchase creates and approves) | Must a different person approve (maker-checker)? |
| B-89 | Who approves items and assemblies (equipment models: see B-161) | BR-01B | Stock › Items / Assemblies / Equipment models | **DEFAULT**: Purchase approves (one step). BR-01B proposes a technical review plus a data-steward approval | Confirm Purchase, or name the two approvers |
| B-90 | Code formats | — | All masters | **DEFAULT**: customers `CUST-BLR-000001` (per company), suppliers `SUP-00001`, equipment models `EQM-000001`, items / assemblies the 12-digit class code issued when the draft is saved | Confirm the formats, and whether an item code is issued at save or only at approval |
| B-91 | Two customers with the same GSTIN or phone number | — | New customer / supplier | **DEFAULT** (040, enforced by the database): a second customer with the same GSTIN, or the same mobile / WhatsApp number (last 10 digits), is refused in the same company; the form offers "Use this customer". Branches that share one GSTIN or one phone cannot be separate customers. Older duplicates already on staging stay as they are | Allow branches with one GSTIN / one phone? |
| B-92 | Changing an approved customer or a saved supplier | — | Customers, suppliers | **NOT BUILT**: only pending or rejected customers can be edited, and a saved supplier (always Active now) has no edit screen; a new address / phone / GSTIN has no path | Who may change an approved customer or a supplier, and does a customer change need re-approval? |
| B-93 | Who adds customers | — | Customers; Inward | **DEFAULT**: Sales only (+ New customer in New enquiry). Purchase cannot add a walk-in repair customer at inward; it asks Sales | Should Purchase also add customers (at inward)? |
| B-94 | Customer and supplier fields not built | BR-01C | Customers, suppliers | **NOT BUILT**: party type, business vertical, credit limit, several contacts / addresses per customer, supplier quality status and approved categories | Which of these do you need, and are any mandatory? |
| B-95 | Who maintains HSN codes | — | Masters › HSN codes (Finance), Stock › HSN codes (Purchase) | **DEFAULT**: Finance and Purchase can enter or correct the HSN code of any item, at any status | Confirm, or keep it to Finance only |
| B-96 | Pending customer on a product enquiry | 11A-03 | New enquiry | **DEFAULT**: the screen offers approved customers only; the server also accepts a pending customer on an enquiry (as on a repair inward). Quote issue, orders and invoices refuse a pending customer | Confirm, or refuse pending customers on enquiries too |
| B-97 | Code dictionary (item / assembly classes) | BR-01A | New item / New assembly | **BLOCKED for new classes**: only 4 item classes and 1 assembly class are loaded, so new parts can only use those | Send the approved BR-01A code dictionary to load |
| B-140 | Manual duplicate review note (BR-01B IM-030 / AM-024, BR-01C) | BR-01B | New customer, New supplier, Stock › New item | **PRODUCT OWNER, 28 Dec 2026**: the typed "duplicate review note" is no longer asked for or required on customers, suppliers and items (migration 056 lets new items store none). The automatic check replaces it: same GSTIN (customers + suppliers) or same mobile / WhatsApp (customers) is refused; the same name needs "This is a different …" ticked (customers, suppliers, items). Existing notes are kept. New assembly (Assembly Master) and New equipment model still require the note (and their forms collect it). Re-checked 29 Dec 2026: the server and every form agree (create AND edit); a "Duplicate review note is required" error on saving a customer means the server running is older than this change | Confirm dropping the note (the BR-01B workbook made it mandatory). Should New assembly and New equipment model drop it too? Should a supplier with the same mobile number also be blocked (today it is only a warning)? |
| B-141 | Sales order whose every line was short-closed before anything shipped | 11C-09 | Purchase → Sales order → Next step | **NOT BUILT**: such an order has nothing to deliver or invoice, and closure needs at least one invoice, so it can never close. Cancellation is refused once the order is verified with reservations / outwards history. The order page's Next step shows "Close the order" as blocked with this reason | Should a fully short-closed order be closable with no invoice (closure reason only), or cancelled instead? Who decides? |
| B-142 | Who acts on each step shown in "Next step" and the dashboard task lists | — | Every record page's Next step card, every role dashboard | **DEFAULT**: the card names the role the system already enforces for that step (e.g. Purchase records payment terms, Finance confirms the advance and raises the invoice, Stores receives the supplier PO). No new rule; the card only reads what the database already checks | Confirm the step owners as shown (in particular: Purchase, not Stores, does dispatch / proof of delivery; Purchase, not Sales, records payment terms) |
| B-143 | Labour-only repair before the customer authorises the job | BR-05 / BR-07 | Job → Next step | **AS BUILT (038)**: a repair that needs no parts can start as soon as the inspection is accepted; nothing waits for the BR-05 authorisation (only parts need it). The job's Next step therefore shows "Start the repair" (engineer) next to "Prepare the customer quote" (Purchase) | Should a labour-only repair wait for the customer's authorisation (quote accepted + PO / Job Order / email), like parts do? |
| B-144 | Unit that will not be repaired (no fault found, not repairable, quote rejected, repair stopped) | BR-07 #3, BR-08 #7 | Job → Next step | **NOT BUILT**: there is no "return unrepaired" step. The Next step offers what exists today: Sales can waive the job (no-charge closure) or Purchase revises the quote; dispatch still needs a BR-07 dispatch release, which needs a passed test | Define the return-unrepaired path: who decides, is an inspection fee charged, and how does the unit leave (delivery challan without a test)? |
| B-145 | Stores screen for a supplier's replacement goods (BR-13) | 13C, BR-06 | Supplier return → Next step "Receive the replacement from the supplier" | **NOT BUILT (UI)**: the API exists (`POST /supplier-return-source-lines/:id/replacement-grn`, Stores) but no Stores screen offers it, so the Next step names Stores with no button. Also listed as skipped in the 051 alerts | Should Stores get a "Replacements due" list (receive + post the replacement GRN), or should Purchase record it? |
| B-146 | Must an item have its HSN code before it can be sold? | BR-01B IM-026, BR-11, 026 | Item Master, product quote / sales order, Finance › Masters › HSN codes | **DEFAULT (flag early, no hard block)**: an item without an HSN code can still be quoted and ordered, but it is flagged from the quote on: "No HSN code" on the quote / order line and the Item Master list, a Finance task "Items on open sales missing an HSN code" (dashboard + Masters badge), and a parallel Finance step on the quote / order Next step. The invoice itself stays the hard stop (as before). Repair invoices are not affected (they use the service SAC 998732, see B-8) | Should HSN instead be REQUIRED earlier, e.g. before a quote can be issued, an order verified, or an item approved, so a sale can never reach invoicing without one? Note that Purchase creates items and both Finance and Purchase can enter the HSN (B-95) |
| B-147 | How should a partly accepted repair job be invoiced? | BR-08 #1, BR-05 | Purchase → job → Authorisation; job Next step; Finance → repair invoice | **BLOCKED, warned early**: a job authorised for less than its quote (e.g. ₹250 against a ₹2,500 quote) can be authorised and repaired, but its repair invoice is refused, because an invoice bills the whole quote. The warning now shows while Purchase types the allocation amount, at verify and at authorise, and once authorised the job's Next step shows "Invoice will be refused" with the fix (revise the quote to the accepted scope, or the customer authorises the full quote; then allocate and authorise again) | How should a partly accepted job be invoiced? Options: (a) invoice only the authorised amount as one line, (b) the customer accepts individual quote lines and only those are invoiced, (c) always require a revised quote for the accepted scope (today's behaviour, made explicit) |
| B-148 | Order invoiced in full, then short-closed | BR-11 #6, 039 | Product sales order → Close | **NOT BUILT**: if a line was invoiced for its full quantity and later short-closed (less delivered), the order can never close, because closing needs invoiced = due, and there is no part-quantity credit note for product invoices (only a full cancellation). The order's Next step now says so up front instead of failing at Close | Should a short-close after invoicing raise a part credit note (who approves it), cancel and re-issue the invoice, or be refused while the line is invoiced? |
| B-149 | Re-sourcing after a supplier PO is cancelled or short-shipped | BR-11, BR-06 | Product sales order → Sourcing | **GAP**: a sourcing approval stays tied to its supplier PO. The order screen now shows which PO a line is on (and refuses a second PO with the reason), but there is no way to cancel a supplier PO, so a line whose supplier failed cannot be bought again from another supplier (see the PO register decision 2) | Who may cancel a supplier PO, and should the line's sourcing approval be freed (or a new one required) so it can be bought elsewhere? |
| B-150 | Refund before the customer has paid | BR-12 #5, 031 | Returns → credit note → Refund | **DEFAULT**: a sales-return refund cannot exceed what the customer actually paid on the invoice; the return's Next step now shows "Nothing can be refunded yet" with the reason before Finance tries | When the customer has not paid, should the credit note be set off against the open invoice (adjustment) instead of a refund? |
| B-151 | Which part number wins when several were entered | 057 | Every line that shows a part number | **DEFAULT**: product sales: the quote line's part number > the Sales enquiry line > the Item Master part. Repair: the supplier's quoted part > the engineer's requested part > the Item Master part. Each screen shows where the value came from ("from supplier quote") | Is this the right order? Should the supplier's quoted part ever replace what the customer asked for on a sales quote? |
| B-152 | Manufacturer required with an Item Master part number | 057 | Stock › Items (new item / Part number) | **DEFAULT**: a part number is optional, but if one is entered a manufacturer is required (the system stores a part number against its maker). Finance can't change part numbers (HSN only) | OK? Should Stores also be able to correct a part number? |
| B-153 | Customer PO on a product invoice | 057, BR-11 | Product invoice | **DEFAULT**: the invoice prints the customer PO from the VERIFIED purchase-order evidence (as before). The order screen shows the PO typed on the order, else the one on the evidence, and the evidence drawer now reuses the order's PO number instead of asking again, so the two stay equal | If the two ever differ (older orders), which should print? |
| B-154 | Issued documents keep the reference they were issued with | 057, CLAUDE §4t | Issued invoices / delivery challans | **DEFAULT**: an issued invoice keeps its own frozen copy of the customer PO (legal snapshot); correcting the PO afterwards changes every live screen but not an issued invoice. Delivery challans and invoices read the customer's DC no. live | Should a correction after issue require a credit note + re-issue? |
| B-155 | Supplier quote no. on a product-sales PO | 057, 053 | Purchase / Stores / Finance PO screens | **DEFAULT**: a buy-to-order PO shows the supplier's quote number only when the priced quote line was costed on that same supplier's offer; a repair PO shows the quote numbers of the offers its lines came from | OK? |
| B-156 | Payment terms required at sales-order verification | 11B-02, 053 | Purchase → Sales order → Verify | **DEFAULT** (29 Dec 2026): verify now also records the customer's payment terms (advance or "no advance") unless the company advance policy is NONE or terms already exist. Recorded terms still can't be changed afterwards | OK? |
| B-157 | Quote valid-until in the past | 11A, BR-04 | Quote create / revise | **DEFAULT**: a validity date before today (company timezone) is refused at entry; the repair quote validity itself stays optional | OK? |
| B-158 | Supplier quotation request channel | 058 | RFQ / enquiry → Send to supplier | **DEFAULT**: Purchase picks Email or WhatsApp per send; the request is logged to the outbox (SUPPRESSED while messages are off). Needs an approved RFQ_QUOTE_REQUEST template + provider credentials (section 4 items 8-9) before anything goes out. No PDF of the RFQ is attached | Template wording + approve |
| B-159 | Old free-typed repair RFQ suppliers | 058 | RFQ → Suppliers | **DEFAULT**: invitations saved before 29 Dec 2026 with a typed supplier name stay as they are (offers / POs on them still work); every NEW invitation must pick a Supplier Master supplier | OK? |
| B-160 | Stock that arrives after the job was released | BR-05 (001) | Job → Authorisation → Reserve | **DEFAULT** (as the schema stands): a reservation is capped at what the release's stock recheck saw and a job has one release per authorisation, so a part whose GRN posts after the release is reserved by "Recheck stock now" = authorise again on the same verified customer order → fresh recheck → release → reserve (each step audited) | OK, or should a fresh recheck + new release be allowed under the same authorisation (needs a change to the client-reviewed 001 schema)? |
| B-161 | Equipment model approval | 059 | Stock › Equipment models; Inward › Add equipment group › + New equipment model | **PRODUCT OWNER, 30 Dec 2026** (supersedes the B-89 default for equipment models): only Purchase creates equipment models, so a model Purchase creates is APPROVED at once (no approval step) and its jobs can be invoiced. The duplicate check at creation stays; the status column, the approve / reject screen (for any model still pending) and the invoice rule "equipment model must be approved" are unchanged, so a model created by another role in future would still need approval. Migration 059 approved the Purchase-created models that were still pending | — |
| ~~B-162~~ | ~~Default order of worklists~~ | — | Every list (all roles) | **DECIDED 30 Dec 2026** (product owner): every list opens newest first (last activity) everywhere, including the worklists that used to put waiting work first (Purchase Requests, Sales To send, Stores Receive, invoice queue, sourcing, masters, credit-note requests, warranty cases, quarantine, outsourced jobs, engineer worklists). The Sort control (newest / oldest, and priority where rows have one) is remembered per user; status tabs and filters narrow to the waiting work | — |
| ~~B-163~~ | ~~What "last activity" means for sorting~~ | — | Every list | **DECIDED 30 Dec 2026** (product owner, as built): a row's last activity is the newest of its own dates (created, sent, released, acknowledged, shipped, issued, decided, closed, cancelled…; updated-at where the table has one); jobs also count audit events about the job. Notifications stay in arrival order. Report catalogue, My access and report results are not sortable | — |
| B-164 | Date bounds where the rule had to be judged | — | Every date picker (all roles) | **DEFAULT** (product owner rule of 30 Dec 2026: plans not in the past, records not in the future, anything unclear = record): supplier quote valid-until, PO expected delivery / arrival, outsourcing expected return, material request required-by, RFQ needed-by, stock reservation expiry and **holidays** are plans (a past holiday can no longer be added; before, only removing one was blocked). Report date filters (MIS From / To) are treated as records (To can't be after today). List filters on the server (stock journal from / to, Sales quotes valid-until-before, receipts month) are searches, not entries, and stay unbounded. Today = India time; timestamps allow 5 minutes of clock drift | Confirm, or name any date that should allow both (e.g. back-dated holidays for old SLA history, a future-dated customer PO) | — |

### Repair, sales delivery, job control and notifications (added 9 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-98 | Repair with no parts / parts reserved but not issued | — | Engineer → Repair | **DEFAULT** (038): a labour-only or no-fault job can be repaired, tested and released with no parts. If parts are reserved for the job but not yet issued, the repair cannot start until Purchase issues them | Should an engineer be able to start work while reserved parts are still waiting? |
| B-99 | Short-closed sales order line already invoiced | 11C-07 | Purchase → Sales order → Short-close | **NOT BUILT**: short-closing records that the balance will not be delivered. With "invoice at dispatch", goods invoiced but never delivered need a credit; the system does not raise one automatically (Finance must use a credit note) | How is the undelivered, already-invoiced balance credited? Who may short-close (built: Purchase)? |
| B-100 | Customer de-duplication scope | — | New customer | **DEFAULT**: one customer per GSTIN and per phone number within a company (BLR / CHN). The system has 2 companies, not 6 branches: branches inside a company share one customer list. Phone number stays optional | Should the check be per branch (needs branches in the system) or across both companies? |
| B-101 | Does a job on hold pause its SLA clocks | — | Purchase → Job → Put on hold | **DEFAULT**: no, the clocks keep running (the hold is recorded with "pause SLA = no") | Should a hold pause SLA timers, and does that need approval? |
| B-102 | Who may hold, resume or cancel a job | — | Purchase → Job header | **DEFAULT**: Purchase only, with a reason. Cancel is refused while the job is invoiced, dispatched, holds parts or reservations, has an open supplier PO or an open session; a cancelled job never reopens. The customer is not told automatically | Confirm the role, and whether the customer must be informed / the unit returned (no path yet) |
| B-103 | Who receives each in-app alert | — | Bell icon, every role | **DEFAULT**: role-wide alerts go to every active user of that role (e.g. all Purchase users get "Inspection report to review"). "Dispatch to release" goes to Purchase (only Purchase can release). Management gets report-access approvals only: there is no approval-above-limit workflow and no KPI sign-off workflow to alert on | Confirm the recipients; name the Management approvals and KPI sign-off you want alerts for |
| B-104 | Reminder rules | — | Bell icon; outbox | **DEFAULT**: PO not acknowledged 3 days after release (repeats every 3 days); no GRN 5 days after the supplier acknowledged; GRN not posted after 5 days; invoice due within 3 days (Finance only) and unpaid 3 days after the due date (Finance + customer reminder, repeats every 3 days). Periods are editable in Settings › Notifications | Confirm the rules and whether reminders repeat |
| B-105 | Message wording | — | Settings › Notifications; outbox | **NOT SENT**: default English templates exist for quote sent, PO released / follow-up, invoice raised and payment reminder, but none is approved, so nothing is sent even when sending is switched on | Approve or rewrite each template; list the WhatsApp template names Meta approved |
| B-106 | Who may read priced records | — | Quotes, sales orders | **DEFAULT**: repair quotes = Purchase, Sales, Finance, Management; quote responses = Purchase, Sales, Management; product enquiries / quotes / orders / outwards = Sales, Purchase, Finance, Management. Engineers, Stores and the System Admin are refused. BOM lines = Purchase only | Confirm |
| B-107 | Cancelling a dispatch batch | — | Purchase › Dispatch | **NOT BUILT**: a dispatch batch cannot be cancelled once created; a wrong batch has no undo path | Say whether a DRAFT batch may be cancelled, and by whom |
| B-108 | Payment modes | — | Finance › Receipts | **DEFAULT**: the receipt form offers a fixed list (NEFT, RTGS, IMPS, UPI, cheque, cash, other) | Confirm the list |
| B-109 | When Sales asks for customer feedback on a warranty case | — | Support cases | **DEFAULT**: the "Record customer feedback" button shows once the case is DECIDED or CLOSED (one feedback per case) | Confirm the timing |
| B-110 | Who may list all support cases | — | Support cases | **DEFAULT**: the desk lists are role-locked (all roles except Stores and System Admin); the older raw list of cases / credit-note requests is still readable by every signed-in role | Confirm, so the raw list can be locked to the same roles |

### Tester / client feedback batch (added 14 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-111 | Sending quotes / invoices to the customer by WhatsApp or email | S2 | Sales › quote; Sales › product quote; Finance › invoice ("Send to the customer") | **BUILT, NOT SENDING**: the buttons log the request in the outbox for that one channel. Nothing reaches the customer until (a) external messages are switched on in Settings › Notifications, (b) the quote / invoice templates are approved (B-105), and (c) the WhatsApp Business API and SMTP credentials are loaded on the server (section 4, items 8 and 9). The screen lists whichever of these is still missing. The message carries the document number and amount only: there is no PDF attachment or customer download link yet | Should the message attach the PDF, or carry a secure link the customer can open without a login? Who may send (built: quotes = Sales / Purchase, invoices = Finance)? |
| B-112 | Customer and supplier mobile now mandatory | S1 / P3 | New customer, New supplier | **CLIENT-REQUESTED (14 Dec)**: a new customer or supplier cannot be saved without a valid 10-digit Indian mobile. A customer saved earlier without one must add it the next time it is edited. Landlines are still refused (046) | Confirm landlines never need to be stored (no separate landline field) |
| B-113 | Courier docket / AWB on an inward receipt | P1 | Purchase › Inward › New JIN | **CLIENT-REQUESTED (14 Dec)**: channel is mandatory; for COURIER the docket / AWB number is mandatory. The courier company name stays optional | Should the courier company name be mandatory too? |
| B-114 | Inspection report before the timer | E1 | Engineer › Inspection | **CLIENT-REQUESTED (14 Dec)**: the report stays locked until the engineer has started the inspection timer on their current assignment; the server refuses a submit without one. A reassigned engineer must start their own timer | Confirm a reassigned engineer must start a new timer |
| B-115 | What the red tab badges count | P4 | Every role's top nav (engineer: My jobs / Returns) | **DEFAULT**: each badge counts the work waiting for that ROLE in that tab that arrived after the user last opened it; it clears when the tab is opened and drops when the work is handled (hover shows the full waiting count). Purchase: units to verify, unassigned jobs + reports to review, material requests, unsent RFQs, POs to release, enquiries to quote + orders to verify, customers to approve, returns to decide. Sales: repair quotes released to them, product quotes to send, their rejected customers. Stores: POs to receive, GRNs to post. Finance: product orders ready to invoice, advances to confirm, dispatched repair jobs to invoice, overdue invoices, return / warranty credit notes, supplier AP. Engineer: new jobs + parts to acknowledge, returns to inspect. Management / Admin: report grants they can approve. There is still no "approval above limit" or KPI sign-off workflow for Management (B-103) | Confirm what each tab should count; name any Management approvals to add |
| B-116 | Quote whose Sales person has left | — | Sales › To send | **DEFAULT**: a released or sent repair quote whose Sales person is no longer active shows for every Sales user, marked "Unassigned", and any of them can take it over (recorded with who / when). Purchase cannot move a quote between two active Sales people | Should Purchase (or a Sales lead) be able to reassign a released quote between active Sales people? |
| B-117 | Choosing the Sales person for a product quote | — | Purchase › Sales & supply › Quote › Issue | **DEFAULT**: a product quote always goes to the Sales person who took the enquiry (shown on the Issue panel); the enquiry record cannot be changed after it is registered, so Purchase does not pick. Product quotes stay visible to every Sales user | Should Purchase be able to issue a product quote to a different Sales person? |
| B-118 | Demo logins | — | Staging | **DONE (14 Dec)**: one active login per department (DEMO-PUR, SAL, STO, FIN, MGT, ADM, ENG) plus EMP-PUR-01, kept so a supplier return can be authorised by a second Purchase person (the person who registers it can't authorise it). Extra engineer / Sales / Stores logins were suspended after their open work moved to the demo login | Keep EMP-PUR-01, or remove it (then supplier-return authorisation can't be tested on staging)? |
| B-119 | Ship-to address on a product outward | — | Purchase → Sales & Supply → Outward | **DEFAULT**: recipient and destination are pre-filled from the customer master (contact person, billing address) and stay editable. The master has no separate delivery / ship-to address | Should customers have their own delivery address(es) in the master, separate from the billing address? |
| B-120 | Repair quote lines from the material request | — | Purchase → job → Quote | **DEFAULT**: a new repair quote starts with one MATERIAL line per line of the job's latest sent material request (part, qty, UoM); Purchase adds prices and any labour / service lines. Nothing is priced automatically | Should labour / inspection lines also be suggested? From what? |
| B-121 | Engineers and customer contact details | — | Engineer → job | **DEFAULT**: unchanged, engineers see no customer details (the BR-10 engineer scope excludes customer fields). The live customer card is shown to Purchase, Sales, Finance and Management | Should engineers see the customer's contact person / phone (e.g. for site visits)? |

### Sending repair jobs to an external vendor (added 20 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-122 | Who can send a job out, and is there an approval | — | Purchase → job → External vendor | **DEFAULT**: any Purchase user can plan, ship, receive back and cost a send-out. There is no approval step and no value limit. Management sees the list read-only. There is no separate External Coordinator role, as requested | Should a send-out above some amount, or any send-out, need Management approval? |
| B-123 | Which suppliers can do outside repairs | — | Purchase → Stock → Suppliers | **DEFAULT**: Purchase marks a supplier as a "service subcontractor" (Yes / No on the supplier). Only those suppliers can be picked. Changing the flag is recorded with who and when | Is a simple Yes / No enough, or do you need the repair categories / equipment types each vendor handles? |
| B-124 | Challan numbering for units sent to a vendor | — | External vendor → Ship → Print challan | **DEFAULT**: the job-work delivery challan to the vendor uses the SAME challan number series as customer dispatches (e.g. 418/BIAPL/NA/2026-27). It says "customer-owned equipment sent to a job worker for repair and return. Not a sale" | Do you want a separate series for vendor challans? Does your CA need extra job-work details on it (e.g. ITC-04 fields, a return-by date under GST rules)? |
| B-125 | What counts as the external cost of a job | — | External vendor → Job cost; Management → Reports → Job profitability | **DEFAULT**: the vendor invoice amount (before tax) once Purchase records it, otherwise the agreed cost. It is added to the job's cost and taken off the provisional margin. GST on the vendor invoice and freight to and from the vendor are not included. The vendor invoice is recorded once and cannot be edited | Confirm the cost basis. Should freight be included? Who corrects a wrongly entered vendor invoice? Should the vendor invoice also go to Finance as a payable? (There is no supplier-payables module for repair vendors today.) |
| B-126 | Management seeing vendor costs | — | Management → Jobs → Outsourced | **DEFAULT**: Management sees each send-out (vendor, stage, dates, challan) but not the agreed or invoiced cost, following the existing rule that Management does not see supplier prices on purchase orders. The cost reaches Management only through the governed Job profitability report | Should Management see the external vendor cost on the Outsourced list? |
| B-127 | What happens when the unit comes back | — | Engineer → job | **DEFAULT**: the job returns to the status it had before it was shipped. The engineer writes the repair report without starting an in-house repair timer ("repaired by external vendor"), tests it, and hands it off as usual. If no engineer is assigned, Purchase is asked to assign one | Is an in-house test always required after a vendor repair, or can a vendor's test report be accepted instead? |
| B-128 | Late returns | — | Purchase → Jobs → Outsourced (Overdue) | **DEFAULT**: a unit still at the vendor after its expected return date is marked Overdue on the list and the job tab. No automatic reminder is sent to the vendor or to Purchase | Do you want a reminder (to whom, after how many days) and a way to change the expected return date? |
| B-130 | Sending a job out before the customer has authorised it | — | Job page header, Repair & test tab | **DEFAULT**: "Send to external vendor" appears only once the job's customer authorisation is recorded (as requested). The server itself does not refuse an earlier send-out, so a job could still be sent for diagnosis before a quote if the screens allow it later | Should sending out before authorisation be refused outright, or allowed for diagnosis-only work? |
| B-129 | Work and changes while the unit is with the vendor | — | Job header (hold / cancel), Engineer screens | **DEFAULT**: while a job is with a vendor nothing can move it. It cannot be put on hold, cancelled or reassigned, and no inspection, repair, test or parts issue can start. A send-out can be cancelled only before it ships | Should Purchase be able to recall a unit from the vendor (cancel after shipping), and with what record? |

### Client-demo feedback: buy-to-order sourcing, new parts, external engineers (added 23 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-131 | New parts on an enquiry | — | Sales → New enquiry; Purchase → Sales & Supply → Enquiries | **DEFAULT**: Sales can type a part that is not in the Item Master (description + part number + make). Purchase then links the line to an Item Master item, either an existing one or a new one Purchase creates. The link is made once and cannot be changed. A line must be linked before it can go on a supplier enquiry or a quotation. Sales never creates Item Master items | Confirm. Should Sales also be able to suggest a category or attach a datasheet / photo for a new part? |
| B-132 | Supplier enquiry for a sale | — | Purchase → Sales & Supply → Enquiries → enquiry | **DEFAULT**: one supplier enquiry per customer enquiry, sent to any number of suppliers from the Supplier Master (no limit; more can be added later). It reuses the repair supplier-enquiry records but is kept off the repair "Sourcing" list. **The system does not email the suppliers**: Purchase sends the enquiry outside the system and records each reply | Should the system email / WhatsApp the enquiry to the suppliers (needs the email / WhatsApp setup in section 4)? Is there a minimum number of suppliers to ask? |
| B-133 | Which supplier quote is "lowest" | — | Enquiry → supplier comparison | **DEFAULT**: per line, the lowest landed cost per unit (price after discount + non-recoverable freight / tax), INR quotes only. A quote Purchase marks non-compliant is left out. Ties go to the shorter delivery time. Quotes in another currency are shown but never marked lowest | Confirm the basis. Should foreign-currency quotes be converted (at what rate)? |
| B-134 | Pricing from a quote that is not the lowest | — | Build quote | **DEFAULT**: Purchase may price a line from any compliant supplier quote, but must give a reason when it is not the lowest. No second approval is needed (unlike the repair rule where a non-lowest supplier needs MD evidence on the PO) | Should choosing a non-lowest supplier need approval (MD / Management)? |
| B-135 | Margin rules | — | Build quote | **DEFAULT**: per line, margin as a % (0 to 1000%) or a fixed amount per unit (₹0 or more). Customer price = supplier unit cost + margin, rounded to the paisa, and the system checks it. There is no minimum margin, and no unit conversion between the supplier's unit and the customer's unit. Lines priced by hand (without a supplier quote) are still allowed | Is there a minimum margin, or a margin needing approval? Should hand-priced lines be blocked for buy-to-order sales? |
| B-136 | What counts as customer acceptance before a supplier PO | — | Sales order → supplier sourcing / PO | **DEFAULT**: the supplier PO (and its sourcing step) is refused until Sales records the customer's response ACCEPTED or PART_ACCEPTED on the quotation the order came from. The newest response decides: a later rejection blocks it again. A verified customer PO on its own is not enough | Confirm that the recorded response is the gate (not the verified customer PO / order). Should PART_ACCEPTED count? |
| B-137 | Unquoted enquiry reminder | — | Purchase bell + Enquiries badge | **DEFAULT**: 2 calendar days (48 hours, not working days) after the enquiry is registered, every Purchase user gets "Enquiry not quoted for N days". It repeats once a day until a quotation is issued or the enquiry is cancelled, then clears itself | Calendar or working days? Should it also go to Sales or Management, or escalate after more days? |
| B-138 | External engineers | — | Purchase → Stock → External engineers; Assign engineer → External engineers | **DEFAULT**: an external engineer is a Purchase-managed record (name, mobile, email, skills) linked to one service-subcontractor vendor. Assigning a job to one creates a send-out to that vendor (reason, expected return date, agreed cost), with the job-work challan and receive-back as usual. External engineers have no login, so after the unit comes back an in-house engineer writes the repair report, tests and hands off. A job can be given to an external engineer before inspection or customer authorisation | Confirm. Should external engineers log in? Can a freelance engineer have no vendor? Should the external assignment wait for the customer's authorisation (see B-130)? |
| B-139 | Sales seeing submitted inspection reports | — | Sales bell → job page (read-only) | **DEFAULT**: when an engineer submits an inspection report, every active Sales user gets an information-only alert (no badge, nothing to do) that opens a read-only job page with the report. It goes to all Sales users, not just one owner, because repair jobs have no Sales owner until a quote is released | Should it go only to a named Sales person (e.g. the account owner)? Should Sales see photos and the full findings? |

### Client feedback: customer-scope repair quote, fixed service SAC, external engineer work (added 31 December 2026)

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-165 | What the customer repair quote is built from | — | Purchase → job → Quote (new quote); Sales quote view / preview / print | **DEFAULT**: a new quote starts with ONE repair-service line written from the inward unit: "Repair of <equipment model> (S/N …) — reported fault: <what the customer reported at inward>", which Purchase prices. The customer's reported fault is also printed on the quote ("Your request"). The engineer's material request is shown to Purchase only, labelled "internal, for costing only", and is never copied into lines. Purchase can still edit the line and add lines of any type (labour, freight, a named part) if it chooses; nothing blocks that. Repair invoices no longer print part numbers. | Should the customer quote be limited to repair-service lines only (no parts lines at all), or is Purchase free to add lines? Is the inward "reported fault" the right wording to quote from, or should Sales confirm the scope with the customer first? |
| B-166 | What Purchase-entered external engineer work does | — | Job → Repair & test → External vendor card; Outsourced → send-out | **DEFAULT**: Purchase records, on the send-out, the external engineer's inspection (finding + outcome), material needed (part, qty, UoM), repair result (work, root cause, parts replaced) and photos, in the engineer's name with the Purchase user kept as the person who entered it. Entries can't be edited (add a new one to correct) and can be added from planning until the job is closed. These are records only: a material need does NOT create an engineer material request / supplier enquiry, the inspection does NOT count as the BR-03 inspection report (the job's Inspection stage is not ticked), and the repair result does NOT replace the internal engineer's repair report, test and handoff after the unit comes back. | Should an external engineer's material need start the normal sourcing (enquiry → PO) and their inspection / repair result count as the job's official report, so no internal engineer is needed on an outsourced job? |
| B-167 | What counts as "work done" in the Management engineer breakdown | — | Management → Jobs → Engineer work; Overview "Work done this month" | **DEFAULT**: one count per completed job, never twice. External = the unit came back from an external engineer (send-out received back), dated by the receipt and counted for the engineer named on the send-out (a vendor send-out with no named engineer is counted under the vendor). Internal = any other job whose repair was tested and handed off by an internal engineer, dated by the first handoff, counted for that engineer. Dates are in India time; Management only. | Is "received back" / "handed off" the right moment, or should work count at dispatch or at invoice? Should Purchase see this breakdown too? |

### Sign-in and passwords

| # | Decision | Code | Where it shows | What the system does now | What Brightech must decide |
|---|---|---|---|---|---|
| B-83 | Self-service password reset by email | — | Login → Forgot password? | **NOT BUILT**: no email service is set up and employee records have no email address, so "Forgot password?" says "Contact your System Admin". The System Admin resets the password (temporary password, changed at next sign-in) | Do you want reset-by-email? If yes: which email service / sender address, and each employee's work email |
| B-84 | Password rule | — | Change password | **DEFAULT**: at least 10 characters, 3 of lower-case / upper-case / number / symbol, not containing the login ID. No expiry, no reuse history | Confirm the rule. Should passwords expire, or old ones be blocked from reuse? |
| B-85 | Who can reset a password | — | System Admin → Users | **DEFAULT**: a System Admin resets users of their own company only, never their own password (they use Change password). CHN has no System Admin, so CHN users cannot be reset yet (see section 4, item 3) | Confirm, or name another role (e.g. Management) who may reset passwords |

---

## 4. Information we need from you (data, not decisions)

These are not policy choices. The system is waiting for the values.

1. **BLR company details for invoices**: the real GSTIN, registered address and bank details (account name, bank, account number, IFSC, branch). Staging currently holds test placeholders.
2. **CHN company details**: registered address and bank details. CHN invoicing is blocked until they are entered.
3. **A System Admin user for CHN**: needed to load CHN's confirmed product-sales settings (invoice at dispatch, no payment before closure, no blanket advance).
4. **HSN codes for every item sold**: none of the items has one, so product invoices are refused. Finance can now enter them on Masters › HSN codes (Purchase on Stock › HSN codes).
5. **Warranty period per equipment model**: none set, so all 350 models use the 3-month default.
6. **Holiday list** for each company: none loaded.
7. **RMA turnaround target** (working days): configurable, no value yet.
8. **WhatsApp Business API** (for external notifications): the Meta access token, the phone-number id per sender, and the names of the approved message templates. Until then WhatsApp messages are only logged.
9. **Email sender**: an SMTP account (host, port, user, password) and the sender address / name per company. Until then email messages are only logged.
10. **SMS gateway**: the provider, its API address and token, and the DLT-registered sender id and templates. Until then SMS messages are only logged.
11. **Sender identity per branch** (6 branches): which email address, WhatsApp number and SMS sender id each branch sends from. The system holds one identity per company (BLR / CHN) today; per-branch senders need the branches to exist in the system (see B-100).

---

**Totals: 162 open decisions (section 3) and 11 items of information to supply (section 4).**
