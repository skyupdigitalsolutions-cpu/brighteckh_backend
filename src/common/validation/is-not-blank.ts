import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';
import { fieldLabel } from './field-label';

/**
 * Required text: must be a string with at least one non-space character. `@IsString()` alone accepts "" and "   ",
 * which would let a mandatory field be submitted empty. Message: "<Field> is required."
 */
export function IsNotBlank(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy({
    name: 'isNotBlank',
    validator: {
      validate: (v: unknown) => typeof v === 'string' && v.trim().length > 0,
      defaultMessage: buildMessage((_each, args) => `${fieldLabel(args?.property ?? 'value')} is required.`, options),
    },
  }, options);
}
