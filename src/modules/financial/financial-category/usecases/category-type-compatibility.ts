import { FinancialCategoryType } from '@prisma/client';

export const INCOMPATIBLE_TYPE_MESSAGE =
  'A financial category must have a type compatible with its parent category.';

// An INCOME_EXPENSE parent accepts children of any type. A child of type INCOME_EXPENSE can
// only be under an INCOME_EXPENSE parent. Any other child needs the same type as its parent.
export function isTypeAllowedUnderParent(
  childType: FinancialCategoryType,
  parentType: FinancialCategoryType
): boolean {
  return parentType === FinancialCategoryType.INCOME_EXPENSE || childType === parentType;
}
