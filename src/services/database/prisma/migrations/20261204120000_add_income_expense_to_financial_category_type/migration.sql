/*
  Categories that are both receivable and payable (issue #77), e.g. CDBs or transfers
  between accounts.

  Adds the value INCOME_EXPENSE to the enum FinancialCategoryType. Existing rows are not
  changed, so no diagnostic query is needed. The hierarchy rule (an INCOME_EXPENSE category
  can only be under an INCOME_EXPENSE parent, and an INCOME_EXPENSE parent accepts children
  of any type) is enforced by the create and update use cases, not by the database.
*/

-- AlterEnum
ALTER TYPE "FinancialCategoryType" ADD VALUE 'INCOME_EXPENSE';
