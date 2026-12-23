-- 054 · Fix in 053: the catalogue bridge links to the Item Master through br01_item_id (not item_id), so the sales RFQ line
-- guard compared against a column that does not exist. Re-created from 053 with the right column; nothing else changes.
CREATE OR REPLACE FUNCTION br11_guard_enquiry_rfq_line()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE er br11_enquiry_rfqs%ROWTYPE; rl br04_rfq_lines%ROWTYPE; v_item uuid; v_line_enquiry uuid; v_bridge_item uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A supplier enquiry line cannot be changed.'; END IF;
  SELECT * INTO er FROM br11_enquiry_rfqs WHERE rfq_id = NEW.rfq_id;
  SELECT * INTO rl FROM br04_rfq_lines WHERE id = NEW.rfq_line_id;
  IF rl.rfq_id IS DISTINCT FROM NEW.rfq_id THEN RAISE EXCEPTION 'The RFQ line is on another RFQ.'; END IF;
  SELECT enquiry_id INTO v_line_enquiry FROM br11_enquiry_lines WHERE id = NEW.enquiry_line_id;
  IF v_line_enquiry IS DISTINCT FROM er.enquiry_id THEN RAISE EXCEPTION 'The enquiry line is on another enquiry.'; END IF;
  v_item := br11_enquiry_line_item(NEW.enquiry_line_id);
  IF v_item IS NULL THEN
    RAISE EXCEPTION 'This enquiry line is a new part: link it to an Item Master item before asking suppliers.';
  END IF;
  SELECT br01_item_id INTO v_bridge_item FROM br03_item_catalog_bridge WHERE id = rl.item_bridge_id;
  IF v_bridge_item IS DISTINCT FROM v_item THEN RAISE EXCEPTION 'The RFQ line item differs from the enquiry line item.'; END IF;
  RETURN NEW;
END $$;
