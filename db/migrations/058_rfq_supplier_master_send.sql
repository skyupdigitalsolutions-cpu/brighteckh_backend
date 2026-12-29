-- 058 — Repair RFQ works like the sales buy-to-order sourcing (29 Dec 2026, product owner request).
--
-- 1. Every NEW supplier invitation on ANY RFQ (repair BR-04 or sales buy-to-order) must name an ACTIVE Supplier Master supplier,
--    once per RFQ. Until now only sales RFQs had this rule (053, br11_guard_sales_rfq_invite returned early for repair RFQs, which
--    took a free-typed supplier name + contact). Existing free-text invitations are untouched (the rule runs on INSERT; an UPDATE
--    only refuses a change of supplier).
-- 2. "Send to supplier" asks for a quotation by Email / WhatsApp through the existing notification outbox (event
--    RFQ_QUOTE_REQUEST). The templates are seeded UNAPPROVED, like every 042 template, and the company switch is off by default,
--    so the rows are logged SUPPRESSED and nothing is sent until the client approves templates and provider credentials exist.
-- READ / guard changes only: no table, no column. Additive.

CREATE OR REPLACE FUNCTION br11_guard_sales_rfq_invite()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.supplier_master_id IS DISTINCT FROM OLD.supplier_master_id THEN
      RAISE EXCEPTION 'The supplier of an invitation cannot be changed.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.supplier_master_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM fdn_suppliers s WHERE s.id = NEW.supplier_master_id AND s.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'Pick an active supplier from the Supplier Master.';
  END IF;
  IF EXISTS (SELECT 1 FROM br04_rfq_supplier_invites i WHERE i.rfq_id = NEW.rfq_id AND i.supplier_master_id = NEW.supplier_master_id) THEN
    RAISE EXCEPTION 'This supplier is already on this RFQ.';
  END IF;
  RETURN NEW;
END $$;

INSERT INTO notification_templates(company_id, event_code, channel, subject, body)
SELECT NULL, v.event_code, v.channel, v.subject, v.body
  FROM (VALUES
    ('RFQ_QUOTE_REQUEST', 'EMAIL', 'Request for quotation {{document_number}} from {{company_name}}',
     E'Dear {{recipient_name}},\n\nPlease quote your best price, make, condition and delivery time for the items in our request '
     || E'{{document_number}}:\n{{items}}\n\nReply to this email or call us.\n\n{{company_name}}'),
    ('RFQ_QUOTE_REQUEST', 'WHATSAPP', NULL,
      '{{company_name}} requests a quotation ({{document_number}}): {{items}}. Please reply with price, make and delivery time.')
  ) AS v(event_code, channel, subject, body)
 WHERE NOT EXISTS (SELECT 1 FROM notification_templates t
                    WHERE t.company_id IS NULL AND t.event_code = v.event_code AND t.channel = v.channel);
