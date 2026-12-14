import { ApiProperty } from '@nestjs/swagger';

/**
 * Carry-forward (14 Dec 2026): a downstream screen shows the customer as the MASTER holds it NOW (a corrected phone / address /
 * GSTIN shows everywhere), never a copy typed again. Read-only context; documents that must freeze a value for legal reasons
 * (an issued invoice's GSTIN / place of supply) keep their own snapshot and show that instead.
 */
export class CustomerContext {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() customer_code!: string;
  @ApiProperty() customer_name!: string;
  @ApiProperty({ type: String, nullable: true }) trade_name!: string | null;
  @ApiProperty({ type: String, nullable: true }) contact_person!: string | null;
  @ApiProperty({ type: String, nullable: true }) mobile!: string | null;
  @ApiProperty({ type: String, nullable: true }) whatsapp!: string | null;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: String, nullable: true }) billing_address!: string | null;
  @ApiProperty({ type: String, nullable: true }) gstin!: string | null;
  @ApiProperty({ type: String, nullable: true }) state_code!: string | null;
  @ApiProperty({ type: String, nullable: true }) state_name!: string | null;
  @ApiProperty({ description: 'customers.status (PENDING_APPROVAL / APPROVED / …)' }) status!: string;
  @ApiProperty() credit_days!: number;
}

export const CUSTOMER_CONTEXT_SQL = `
  SELECT c.id, c.customer_code, c.customer_name, c.trade_name, c.contact_person, c.mobile, c.whatsapp,
         c.primary_email AS email, c.billing_address, c.gstin, c.state_code, s.state_name, c.status, c.credit_days
    FROM customers c LEFT JOIN gst_states s ON s.state_code = c.state_code
   WHERE c.id = $1 AND c.company_id = $2`;

/** Live customer card, company-scoped (null if the id is not a customer of this company). */
export type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export async function customerContext(db: Queryable, customerId: string | null | undefined, companyId: string): Promise<CustomerContext | null> {
  if (!customerId) return null;
  const r = await db.query(CUSTOMER_CONTEXT_SQL, [customerId, companyId]);
  return (r.rows[0] as CustomerContext) ?? null;
}
