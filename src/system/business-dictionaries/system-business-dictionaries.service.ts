import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { ErrorCode } from '../../common/constants/error-code';
import { BusinessException } from '../../common/exceptions/business.exception';
import { BusinessDictionaryItemEntity } from './business-dictionary-item.entity';
import { BusinessDictionaryTypeEntity } from './business-dictionary-type.entity';
import {
  BusinessDictionaryItemInputDto,
  BusinessDictionaryItemQueryDto,
  BusinessDictionaryItemResponse,
  BusinessDictionaryTypeInputDto,
  BusinessDictionaryTypeResponse,
} from './dto/business-dictionary.dto';

@Injectable()
export class SystemBusinessDictionariesService {
  constructor(
    @InjectRepository(BusinessDictionaryTypeEntity)
    private readonly dictionaryTypes: Repository<BusinessDictionaryTypeEntity>,
    @InjectRepository(BusinessDictionaryItemEntity)
    private readonly dictionaryItems: Repository<BusinessDictionaryItemEntity>,
    private readonly dataSource: DataSource,
  ) {}

  async getDictionaryTypes(): Promise<BusinessDictionaryTypeResponse[]> {
    const entities = await this.dictionaryTypes.find({
      relations: { items: true },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    return entities.map((entity) => this.toTypeResponse(entity));
  }

  async createDictionaryType(
    input: BusinessDictionaryTypeInputDto,
    actorId: string,
  ): Promise<BusinessDictionaryTypeResponse> {
    await this.ensureTypeCodeAvailable(input.code);
    const entity = this.dictionaryTypes.create({
      code: input.code,
      name: input.name,
      englishName: input.englishName,
      builtIn: input.builtIn ?? false,
      items: [],
      createdBy: actorId,
      updatedBy: actorId,
    });
    return this.toTypeResponse(await this.dictionaryTypes.save(entity));
  }

  async updateDictionaryType(
    id: string,
    input: BusinessDictionaryTypeInputDto,
    actorId: string,
  ): Promise<BusinessDictionaryTypeResponse> {
    this.assertMatchingId(input.id, id);
    const entity = await this.requireTypeById(id);
    if (entity.builtIn && entity.code !== input.code) {
      throw new BusinessException({
        code: ErrorCode.BUILT_IN_BUSINESS_DICTIONARY_CODE_IMMUTABLE,
        message: '内置业务分类的编码不能修改。',
        status: HttpStatus.CONFLICT,
      });
    }
    await this.ensureTypeCodeAvailable(input.code, id);
    entity.code = input.code;
    entity.name = input.name;
    entity.englishName = input.englishName;
    entity.updatedBy = actorId;
    entity.items = await this.dictionaryItems.findBy({ typeId: id });
    return this.toTypeResponse(await this.dictionaryTypes.save(entity));
  }

  async deleteDictionaryType(id: string, actorId: string): Promise<void> {
    const entity = await this.requireTypeById(id);
    if (entity.builtIn) {
      throw new BusinessException({
        code: ErrorCode.BUILT_IN_BUSINESS_DICTIONARY_CANNOT_BE_DELETED,
        message: '内置业务分类不能删除。',
        status: HttpStatus.CONFLICT,
      });
    }

    await this.dataSource.transaction(async (manager) => {
      const items = manager.getRepository(BusinessDictionaryItemEntity);
      const active = { typeId: id, deletedAt: IsNull() };
      await items.update(active, { updatedBy: actorId });
      await items.softDelete(active);
      const types = manager.getRepository(BusinessDictionaryTypeEntity);
      await types.update(id, { updatedBy: actorId });
      await types.softDelete(id);
    });
  }

  async getDictionaryItems(
    typeCode: string,
    query: BusinessDictionaryItemQueryDto,
  ): Promise<BusinessDictionaryItemResponse[]> {
    const type = await this.requireTypeByCode(typeCode);
    const builder = this.dictionaryItems
      .createQueryBuilder('item')
      .where('item.typeId = :typeId', { typeId: type.id })
      .orderBy('item.createdAt', 'ASC')
      .addOrderBy('item.id', 'ASC');
    if (query.keyword) {
      builder.andWhere(
        '(item.name ILIKE :keyword OR item.englishName ILIKE :keyword OR item.code ILIKE :keyword)',
        { keyword: `%${query.keyword}%` },
      );
    }
    if (query.status) {
      builder.andWhere('item.status = :status', { status: query.status });
    }
    return (await builder.getMany()).map((entity) =>
      this.toItemResponse(entity),
    );
  }

  async createDictionaryItem(
    typeCode: string,
    input: BusinessDictionaryItemInputDto,
    actorId: string,
  ): Promise<BusinessDictionaryItemResponse> {
    const type = await this.requireTypeByCode(typeCode);
    const { code } = input;
    this.validateItemCode(typeCode, code);
    this.validateResourceTypes(typeCode, input.resourceTypes);
    await this.ensureItemCodeAvailable(type.id, code);
    const entity = this.dictionaryItems.create({
      typeId: type.id,
      code,
      name: input.name,
      englishName: input.englishName,
      resourceTypes: typeCode === 'resource-unit' ? input.resourceTypes : [],
      status: input.status,
      remark: input.remark,
      createdBy: actorId,
      updatedBy: actorId,
    });
    return this.toItemResponse(await this.dictionaryItems.save(entity));
  }

  async updateDictionaryItem(
    typeCode: string,
    id: string,
    input: BusinessDictionaryItemInputDto,
    actorId: string,
  ): Promise<BusinessDictionaryItemResponse> {
    this.assertMatchingId(input.id, id);
    const type = await this.requireTypeByCode(typeCode);
    const entity = await this.requireItem(id, type.id);
    const { code } = input;
    this.validateItemCode(typeCode, code);
    this.validateResourceTypes(typeCode, input.resourceTypes);
    await this.ensureItemCodeAvailable(type.id, code, id);
    if (
      (entity.code !== code || entity.englishName !== input.englishName) &&
      (await this.isItemReferenced(typeCode, id))
    )
      throw this.referenced('Referenced item code cannot be changed');
    entity.code = code;
    entity.name = input.name;
    entity.englishName = input.englishName;
    entity.resourceTypes =
      typeCode === 'resource-unit' ? input.resourceTypes : [];
    entity.status = input.status;
    entity.remark = input.remark;
    entity.updatedBy = actorId;
    return this.toItemResponse(await this.dictionaryItems.save(entity));
  }

  async deleteDictionaryItem(
    typeCode: string,
    id: string,
    actorId: string,
  ): Promise<void> {
    const type = await this.requireTypeByCode(typeCode);
    const item = await this.requireItem(id, type.id);
    if (typeCode === 'transport-method') {
      const used: { exists: boolean }[] = await this.dataSource.query(
        `SELECT EXISTS (
        SELECT 1 FROM itinerary_days d
        WHERE $1 = ANY(string_to_array(d.transport, ','))
      ) AS exists`,
        [item.code],
      );
      if (used[0]?.exists)
        throw new BusinessException({
          code: ErrorCode.CONFLICT,
          message: '该交通方式已被行程使用，请禁用或先调整引用。',
          status: HttpStatus.CONFLICT,
        });
    }
    if (await this.isItemReferenced(typeCode, id))
      throw this.referenced('Business dictionary item is referenced');
    await this.dataSource.transaction(async (manager) => {
      const items = manager.getRepository(BusinessDictionaryItemEntity);
      const where = { id, typeId: type.id };
      await items.update(where, { updatedBy: actorId });
      await items.softDelete(where);
    });
  }

  private referenced(message: string) {
    return new BusinessException({
      code: ErrorCode.CONFLICT,
      message,
      status: HttpStatus.CONFLICT,
    });
  }

  /** Ids of the given items still referenced by business records. */
  private async isItemReferenced(
    typeCode: string,
    id: string,
  ): Promise<boolean> {
    const sources: Record<string, string[]> = {
      'country-region': [
        'SELECT country_item_id AS id FROM resource_agencies',
        'SELECT country_item_id FROM inquiries',
        'SELECT country_item_id FROM website_inquiries',
        'SELECT country_item_id FROM tours',
        'SELECT country_item_id FROM direct_ledgers',
      ],
      'city-airport': [
        'SELECT departure_airport_id AS id FROM resource_flights',
        'SELECT arrival_airport_id FROM resource_flights',
      ],
    };
    const queries = sources[typeCode];
    if (!queries) return false;
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT id FROM (${queries.join(' UNION ALL ')}) refs WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows.length > 0;
  }

  private validateItemCode(typeCode: string, code: string): void {
    if (typeCode !== 'vehicle-type' && !/^[A-Za-z][A-Za-z0-9-]*$/.test(code)) {
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '分类项编码须以字母开头，仅限字母、数字和连字符',
        status: HttpStatus.BAD_REQUEST,
      });
    }
  }

  private validateResourceTypes(typeCode: string, resourceTypes: string[]) {
    if (typeCode === 'resource-unit' && resourceTypes.length === 0) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_RESOURCE_TYPES_REQUIRED,
        message:
          'At least one applicable resource type is required for a resource unit',
        status: HttpStatus.BAD_REQUEST,
      });
    }
  }

  private async requireTypeById(
    id: string,
  ): Promise<BusinessDictionaryTypeEntity> {
    const entity = await this.dictionaryTypes.findOneBy({ id });
    if (!entity) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_TYPE_NOT_FOUND,
        message: '业务分类不存在，请刷新后重新选择。',
        status: HttpStatus.NOT_FOUND,
      });
    }
    return entity;
  }

  private async requireTypeByCode(
    code: string,
  ): Promise<BusinessDictionaryTypeEntity> {
    const entity = await this.dictionaryTypes.findOneBy({ code });
    if (!entity) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_TYPE_NOT_FOUND,
        message: '业务分类不存在，请刷新后重新选择。',
        status: HttpStatus.NOT_FOUND,
      });
    }
    return entity;
  }

  private async requireItem(
    id: string,
    typeId: string,
  ): Promise<BusinessDictionaryItemEntity> {
    const entity = await this.dictionaryItems.findOneBy({ id, typeId });
    if (!entity) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_ITEM_NOT_FOUND,
        message: '业务分类选项不存在，请刷新后重新选择。',
        status: HttpStatus.NOT_FOUND,
      });
    }
    return entity;
  }

  private async ensureTypeCodeAvailable(
    code: string,
    excludedId?: string,
  ): Promise<void> {
    const where = excludedId ? { code, id: Not(excludedId) } : { code };
    if (await this.dictionaryTypes.findOne({ where, withDeleted: true })) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_TYPE_CODE_EXISTS,
        message: '该业务分类编码已存在，请更换编码。',
        status: HttpStatus.CONFLICT,
      });
    }
  }

  private async ensureItemCodeAvailable(
    typeId: string,
    code: string,
    excludedId?: string,
  ): Promise<void> {
    const where = excludedId
      ? { typeId, code, id: Not(excludedId) }
      : { typeId, code };
    if (await this.dictionaryItems.findOne({ where, withDeleted: true })) {
      throw new BusinessException({
        code: ErrorCode.BUSINESS_DICTIONARY_ITEM_CODE_EXISTS,
        message: '该业务分类下已有相同的项目编码。',
        status: HttpStatus.CONFLICT,
      });
    }
  }

  private assertMatchingId(bodyId: string | undefined, pathId: string): void {
    if (bodyId && bodyId !== pathId) {
      throw new BusinessException({
        code: ErrorCode.RESOURCE_ID_MISMATCH,
        message: '提交的记录与当前编辑的记录不一致，请刷新后再试。',
        status: HttpStatus.BAD_REQUEST,
      });
    }
  }

  private toTypeResponse(
    entity: BusinessDictionaryTypeEntity,
  ): BusinessDictionaryTypeResponse {
    return {
      id: entity.id,
      code: entity.code,
      name: entity.name,
      englishName: entity.englishName,
      builtIn: entity.builtIn,
      items: (entity.items ?? [])
        .sort(
          (left, right) =>
            left.createdAt.getTime() - right.createdAt.getTime() ||
            left.id.localeCompare(right.id),
        )
        .map((item) => this.toItemResponse(item)),
    };
  }

  private toItemResponse(
    entity: BusinessDictionaryItemEntity,
  ): BusinessDictionaryItemResponse {
    return {
      id: entity.id,
      code: entity.code,
      name: entity.name,
      englishName: entity.englishName,
      resourceTypes: entity.resourceTypes,
      status: entity.status,
      remark: entity.remark,
    };
  }
}
