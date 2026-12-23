-- 055 · Prisma relation fix (same pattern as 004 / 010 / 019): br11_enquiry_rfqs has enquiry_id UNIQUE but a composite FK
-- (company_id, enquiry_id); Prisma needs the composite key to be unique for a one-to-one relation. Adds that key only.
ALTER TABLE br11_enquiry_rfqs ADD CONSTRAINT br11_enquiry_rfqs_company_enquiry_key UNIQUE (company_id, enquiry_id);
