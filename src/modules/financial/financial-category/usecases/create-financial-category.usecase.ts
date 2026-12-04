import { inject, injectable } from 'tsyringe';
import { FinancialCategory } from '@prisma/client';
import { IFinancialCategoryRepository } from './../repositories/ifinancial-category.repository';
import { FINANCIAL_CATEGORY_REPOSITORY } from '../repositories/financial-category.tokens';
import { CreateFinancialCategoryDto } from '../dtos';
import { ConflictError } from '@shared/errors/app-error';
import { INCOMPATIBLE_TYPE_MESSAGE, isTypeAllowedUnderParent } from './category-type-compatibility';

@injectable()
export class CreateFinancialCategoryUseCase {
  constructor(
    @inject(FINANCIAL_CATEGORY_REPOSITORY)
    private readonly financialCategoryRepository: IFinancialCategoryRepository
  ) {}

  async execute(input: CreateFinancialCategoryDto): Promise<FinancialCategory> {
    const name = input.name.trim().toUpperCase();
    const existingCategory = await this.financialCategoryRepository.findMany(
      {
        ledgerId         : input.ledgerId,
        parentCategoryId : input.parentCategoryId,
        name             : name,
      },
      { limit: 1 }
    );

    if (existingCategory.total > 0) {
      throw new ConflictError(
        'A financial category with the same name already exists in this ledger and parent category.'
      );
    }

    if (input.parentCategoryId) {
      const parent = await this.financialCategoryRepository.findById(input.parentCategoryId);

      // A missing parent is left to the foreign key, which prismaCall translates to 409.
      if (parent && !isTypeAllowedUnderParent(input.type, parent.type)) {
        throw new ConflictError(INCOMPATIBLE_TYPE_MESSAGE);
      }
    }

    return this.financialCategoryRepository.create({ ...input, name });
  }
}
