-- 030_br12_prisma_relation_fix.sql
--
-- Purely technical, additive fix for Prisma Client codegen -- same pattern as 004 / 010 / 019. Each column below is
-- already UNIQUE on its own (029), so the composite (company_id, x) FK is functionally one-to-one; Prisma needs a unique
-- index matching the FK fields exactly. Implied by the existing UNIQUE; no new constraint semantics, no business rule.
ALTER TABLE br11_replacement_outwards
  ADD CONSTRAINT br11_replacement_outwards_company_request_uniq UNIQUE (company_id, br12_replacement_request_id);
ALTER TABLE br12_credit_requests
  ADD CONSTRAINT br12_credit_requests_company_disposition_uniq UNIQUE (company_id, disposition_id);
ALTER TABLE br12_repair_links
  ADD CONSTRAINT br12_repair_links_company_disposition_uniq UNIQUE (company_id, disposition_id),
  ADD CONSTRAINT br12_repair_links_company_job_uniq UNIQUE (company_id, service_job_id);
ALTER TABLE br12_replacement_requests
  ADD CONSTRAINT br12_replacement_requests_company_exception_uniq UNIQUE (company_id, advance_exception_id);
ALTER TABLE br12_technical_inspections
  ADD CONSTRAINT br12_technical_inspections_company_line_uniq UNIQUE (company_id, receipt_line_id);
