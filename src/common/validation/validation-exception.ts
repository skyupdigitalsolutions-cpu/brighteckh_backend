import { BadRequestException, ValidationError } from '@nestjs/common';
import { pathLabel } from './field-label';

const isMissing = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * ValidationPipe exceptionFactory: a required field that is absent, null or blank gets ONE message,
 * "<Field> is required." (instead of class-validator's "x must be a string, x should not be empty"); other failures keep
 * their constraint message. Unknown properties keep the standard "property x should not exist".
 */
export function validationExceptionFactory(errors: ValidationError[]) {
  const messages: string[] = [];
  const walk = (list: ValidationError[], path: string[]) => {
    for (const e of list) {
      const p = [...path, e.property];
      const constraints = e.constraints ?? {};
      if (constraints.whitelistValidation) {
        messages.push(constraints.whitelistValidation);
      } else if (Object.keys(constraints).length && isMissing(e.value)) {
        // A conditional rule with its own wording (e.g. "... is required for URGENT / CRITICAL.") keeps it.
        const own = constraints.isNotBlank;
        messages.push(own && !own.endsWith(' is required.') ? own : `${pathLabel(p)} is required.`);
      } else {
        for (const m of Object.values(constraints)) messages.push(m);
      }
      if (e.children?.length) walk(e.children, p);
    }
  };
  walk(errors, []);
  return new BadRequestException({ statusCode: 400, message: [...new Set(messages)], error: 'Bad Request' });
}
