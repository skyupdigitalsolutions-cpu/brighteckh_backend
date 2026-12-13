import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';
import { fieldLabel } from './field-label';

/**
 * Indian mobile number (12 Dec 2026, product owner): exactly 10 digits starting 6-9, optionally prefixed with +91 or 0.
 * Spaces and dashes between digits are allowed ("+91 98450 12345", "098450-12345"). The 10 digits are the same digits the
 * customer duplicate check compares (mdm_phone_key = last 10 digits), so two spellings of one number still collide.
 * Mirrored in the UI: brightech-frontend src/pages/masters/api.ts `isIndianMobile`.
 */
export const INDIAN_MOBILE_RE = /^(?:\+91|0)?[6-9][0-9]{9}$/;
export const MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number';

export function isIndianMobile(v: unknown): boolean {
  return typeof v === 'string' && INDIAN_MOBILE_RE.test(v.trim().replace(/[\s-]+/g, ''));
}

/** "<Field>: enter a valid 10-digit mobile number." */
export function IsIndianMobile(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({
    name: 'isIndianMobile',
    validator: {
      validate: (v: unknown) => isIndianMobile(v),
      defaultMessage: buildMessage((_e, a) => `${fieldLabel(a?.property ?? 'value')}: enter a valid 10-digit mobile number.`, options),
    },
  }, options);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * A free-text "phone / email" contact field: an email address, or else a valid Indian mobile number. Anything typed that is
 * not an email is treated as a phone number and must pass the mobile rule.
 */
export function IsEmailOrIndianMobile(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({
    name: 'isEmailOrIndianMobile',
    validator: {
      validate: (v: unknown) => typeof v === 'string' && (v.includes('@') ? EMAIL_RE.test(v.trim()) : isIndianMobile(v)),
      defaultMessage: buildMessage(
        (_e, a) => `${fieldLabel(a?.property ?? 'value')}: enter an email address or a valid 10-digit mobile number.`, options),
    },
  }, options);
}
