import { requireDictionaryItem } from '../../common/dictionary-items';
import { nextBusinessCode } from '../../common/business-code';
import { ResourceValidationService } from '../common/resource-validation.service';
import { ResourceStatus } from '../common/resource.constants';
import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Repository,
} from 'typeorm';
import { AuthenticatedUser } from '../../auth/auth.types';
import { UserEntity, UserStatus } from '../../users/user.entity';
import { BusinessUnit } from '../../users/user-identity.entity';
import { PageResult } from '../../common/types/page-result';
import { BusinessException } from '../../common/exceptions/business.exception';
import { ErrorCode } from '../../common/constants/error-code';
import { BusinessDictionaryItemEntity } from '../../system/business-dictionaries/business-dictionary-item.entity';
import { AgencyContactEntity, AgencyEntity } from './agency.entity';
import {
  AgencyContactResponse,
  AgencyDetailResponse,
  AgencyListItemResponse,
  AgencyQueryDto,
  CreateAgencyContactDto,
  CreateAgencyDto,
  UpdateAgencyContactDto,
  UpdateAgencyDto,
} from './dto/agency.dto';
import {
  actualKeyword,
  actualPage,
  auditResponse,
} from '../common/resource.dto';
import { assertMatchingId, assertVersion } from '../common/resource-errors';
import {
  ensureCodeAvailable,
  requireResource,
  requireResourceForUpdate,
  insertResource,
} from '../common/resource-service.helpers';

@Injectable()
export class AgenciesService {
  constructor(
    @InjectRepository(AgencyEntity)
    private readonly agencies: Repository<AgencyEntity>,
    @InjectRepository(AgencyContactEntity)
    private readonly contacts: Repository<AgencyContactEntity>,
    private readonly dataSource: DataSource,
    private readonly validation: ResourceValidationService,
  ) {}

  async coordinators(businessUnit: BusinessUnit) {
    if (businessUnit !== 'shengxu')
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '请选择有效的业务范围。',
        status: HttpStatus.BAD_REQUEST,
      });
    const users = await this.dataSource.manager
      .createQueryBuilder(UserEntity, 'user')
      .innerJoin('user.identities', 'identity')
      .innerJoin('identity.roles', 'role')
      .where('user.status = :status', { status: UserStatus.Enabled })
      .andWhere('user.isSuperuser = false')
      .andWhere('identity.scope = :businessUnit', { businessUnit })
      .andWhere("role.code = 'COORDINATOR' AND role.isEnabled = true")
      .orderBy('user.nickname', 'ASC')
      .getMany();
    return users.map(({ id, nickname, username }) => ({
      id,
      name: nickname,
      username,
    }));
  }

  private async requireCoordinator(
    coordinatorId: string,
    businessUnit: BusinessUnit,
    manager: DataSource['manager'],
  ) {
    const coordinator = await manager
      .createQueryBuilder(UserEntity, 'user')
      .innerJoin('user.identities', 'identity')
      .innerJoin('identity.roles', 'role')
      .where('user.id = :coordinatorId', { coordinatorId })
      .andWhere('user.status = :status', { status: UserStatus.Enabled })
      .andWhere('user.isSuperuser = false')
      .andWhere('identity.scope = :businessUnit', { businessUnit })
      .andWhere("role.code = 'COORDINATOR' AND role.isEnabled = true")
      .getOne();
    if (!coordinator)
      throw new BusinessException({
        code: ErrorCode.INQUIRY_OWNER_INVALID,
        message: '请选择当前业务范围内有效的计调。',
        status: HttpStatus.BAD_REQUEST,
      });
    return coordinator;
  }

  private async coordinatorNames(ids: (string | null)[]) {
    const uniqueIds = [...new Set(ids.filter((id): id is string => !!id))];
    if (!uniqueIds.length) return new Map<string, string>();
    const users = await this.dataSource.manager.getRepository(UserEntity).find({
      where: { id: In(uniqueIds) },
      select: { id: true, nickname: true },
      withDeleted: true,
    });
    return new Map(users.map((user) => [user.id, user.nickname]));
  }

  private async requireParent(
    parentId: string | null,
    agency: {
      id?: string;
      parentId?: string | null;
      businessUnit: BusinessUnit;
    },
    manager: DataSource['manager'],
    lockedParent?: AgencyEntity | null,
  ): Promise<AgencyEntity | null> {
    if (!parentId) return null;
    if (parentId === agency.id)
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '父级不能选择当前组团社',
        status: HttpStatus.BAD_REQUEST,
      });
    const repository = manager.getRepository(AgencyEntity);
    const parent =
      lockedParent ??
      (await requireResourceForUpdate(
        repository,
        parentId,
        ErrorCode.AGENCY_NOT_FOUND,
      ));
    if (
      parent.parentId ||
      parent.businessUnit !== agency.businessUnit ||
      (parent.status !== ResourceStatus.Enabled && parentId !== agency.parentId)
    )
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '父级必须是同业务有效的一级组团社',
        status: HttpStatus.BAD_REQUEST,
      });
    if (agency.id && (await repository.existsBy({ parentId: agency.id })))
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '已有二级组团社的一级不能改为二级',
        status: HttpStatus.BAD_REQUEST,
      });
    return parent;
  }

  private agencyName(shortName: string, parent: AgencyEntity | null): string {
    const name = parent ? `${parent.name}-${shortName}` : shortName;
    if (name.length > 150)
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '组团社完整名称不能超过150字',
        status: HttpStatus.BAD_REQUEST,
      });
    return name;
  }

  // Business unit here is the coordinator binding, not a resource scope.
  private agencyBusinessUnit(
    input: Pick<CreateAgencyDto, 'businessUnit'>,
    actor: AuthenticatedUser,
  ): BusinessUnit {
    if (actor.scope !== 'headquarters' && actor.scope !== input.businessUnit)
      throw new BusinessException({
        code: ErrorCode.AUTH_FORBIDDEN,
        message: '无权维护其他业务的组团社',
        status: HttpStatus.FORBIDDEN,
      });
    return input.businessUnit;
  }

  private listBuilder() {
    return this.agencies
      .createQueryBuilder('agency')
      .leftJoinAndSelect('agency.parent', 'parent')
      .leftJoin('agency.country', 'country')
      .addSelect(['country.id', 'country.name'])
      .loadRelationCountAndMap('agency.contactCount', 'agency.contacts')
      .loadRelationCountAndMap('agency.childCount', 'agency.children')
      .addSelect(
        "CAST(SUBSTRING(agency.code FROM '[0-9]+$') AS bigint)",
        'agency_sequence',
      )
      .orderBy('agency_sequence', 'ASC')
      .addOrderBy('agency.code', 'ASC')
      .addOrderBy('agency.id', 'ASC');
  }
  async branches(
    ranges: { parentId: string; offset: number; limit: number }[],
  ) {
    const ranked = await this.dataSource.query<
      { idx: number; ids: string[]; total: number }[]
    >(
      `WITH requested AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS q(idx int,"parentId" uuid,"offset" bigint,"limit" int)),
 ranked AS (SELECT id,parent_id,row_number() OVER(PARTITION BY parent_id ORDER BY CAST(SUBSTRING(code FROM '[0-9]+$') AS bigint),code,id) AS rn
 FROM resource_agencies WHERE deleted_at IS NULL AND parent_id IN (SELECT "parentId" FROM requested))
 SELECT q.idx, count(r.id)::int AS total,
 COALESCE(array_agg(r.id ORDER BY rn) FILTER(WHERE rn>q."offset" AND rn<=q."offset"+q."limit"),'{}') AS ids
 FROM requested q LEFT JOIN ranked r ON r.parent_id=q."parentId" GROUP BY q.idx ORDER BY q.idx`,
      [JSON.stringify(ranges.map((range, idx) => ({ ...range, idx })))],
    );
    const ids = ranked.flatMap((row) => row.ids);
    const entities = ids.length
      ? await this.listBuilder()
          .where('agency.id IN (:...ids)', { ids })
          .getMany()
      : [];
    const names = await this.coordinatorNames(
      entities.map((entity) => entity.coordinatorId),
    );
    const map = new Map(
      entities.map((entity) => [
        entity.id,
        this.toListResponse(
          entity,
          names.get(entity.coordinatorId ?? '') ?? null,
        ),
      ]),
    );
    return ranked.map(({ total, ids }) => ({
      total,
      list: ids.flatMap((id) => map.get(id) ?? []),
    }));
  }
  async list(
    query: AgencyQueryDto,
  ): Promise<PageResult<AgencyListItemResponse>> {
    const page = actualPage(query);
    const builder = this.listBuilder()
      .skip((page - 1) * query.pageSize)
      .take(query.pageSize);
    if (query.parentOnly === 'true')
      builder.andWhere('agency.parentId IS NULL');
    if (query.parentId)
      builder.andWhere('agency.parentId = :parentId', {
        parentId: query.parentId,
      });
    if (query.businessUnit)
      builder.andWhere('agency.businessUnit = :businessUnit', {
        businessUnit: query.businessUnit,
      });
    const keyword = actualKeyword(query);
    if (keyword)
      builder.andWhere(
        '(agency.code ILIKE :keyword OR agency.name ILIKE :keyword OR agency.city ILIKE :keyword OR country.name ILIKE :keyword OR agency.email ILIKE :keyword)',
        { keyword: `%${keyword}%` },
      );
    if (query.status)
      builder.andWhere('agency.status = :status', { status: query.status });
    const [entities, total] = await builder.getManyAndCount();
    const coordinatorNames = await this.coordinatorNames(
      entities.map((entity) => entity.coordinatorId),
    );
    return {
      list: entities.map((entity) =>
        this.toListResponse(
          entity,
          coordinatorNames.get(entity.coordinatorId ?? '') ?? null,
        ),
      ),
      total,
      page,
      pageSize: query.pageSize,
    };
  }

  async get(id: string): Promise<AgencyDetailResponse> {
    const entity = await this.agencies.findOne({
      where: { id },
      relations: { contacts: true, parent: true, country: true },
    });
    if (!entity)
      throw new BusinessException({
        code: ErrorCode.AGENCY_NOT_FOUND,
        message: '组团社不存在，请重新选择。',
        status: HttpStatus.NOT_FOUND,
      });
    const coordinatorNames = await this.coordinatorNames([
      entity.coordinatorId,
    ]);
    return {
      ...this.toListResponse(
        entity,
        coordinatorNames.get(entity.coordinatorId ?? '') ?? null,
      ),
      contactCount: entity.contacts.length,
      childCount: await this.agencies.countBy({ parentId: id }),
      contacts: entity.contacts.map((item) => this.toContactResponse(item)),
    };
  }

  async create(
    input: CreateAgencyDto,
    actor: AuthenticatedUser,
  ): Promise<AgencyDetailResponse> {
    const businessUnit = this.agencyBusinessUnit(input, actor);
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(AgencyEntity);
      const parent = await this.requireParent(
        input.parentId ?? null,
        { businessUnit },
        manager,
      );
      const coordinator = await this.requireCoordinator(
        input.coordinatorId,
        businessUnit,
        manager,
      );
      const code =
        input.code ?? (await nextBusinessCode(repository.manager, 'AGY'));
      await ensureCodeAvailable(repository, code);
      const country = await requireDictionaryItem(
        manager,
        'country-region',
        input.countryItemId,
      );
      const entity = repository.create({
        ...input,
        parentId: parent?.id ?? null,
        parent,
        name: this.agencyName(input.name, parent),
        businessUnit,
        code,
        contacts: [],
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      const saved = await insertResource(repository, entity);
      saved.parent = parent;
      return this.getResponse(saved, [], coordinator.nickname, country.name);
    });
  }

  async update(
    id: string,
    input: UpdateAgencyDto,
    actor: AuthenticatedUser,
  ): Promise<AgencyDetailResponse> {
    assertMatchingId(input.id, id);
    const businessUnit = this.agencyBusinessUnit(input, actor);
    return this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(AgencyEntity);
      const parentId = input.parentId ?? null;
      let entity: AgencyEntity;
      let lockedParent: AgencyEntity | null = null;
      if (parentId && parentId !== id && parentId < id) {
        lockedParent = await requireResourceForUpdate(
          repository,
          parentId,
          ErrorCode.AGENCY_NOT_FOUND,
        );
        entity = await requireResourceForUpdate(
          repository,
          id,
          ErrorCode.AGENCY_NOT_FOUND,
        );
      } else {
        entity = await requireResourceForUpdate(
          repository,
          id,
          ErrorCode.AGENCY_NOT_FOUND,
        );
      }
      if (
        actor.scope !== 'headquarters' &&
        entity.businessUnit &&
        entity.businessUnit !== actor.scope
      )
        throw new BusinessException({
          code: ErrorCode.AUTH_FORBIDDEN,
          message: '无权维护其他业务的组团社',
          status: HttpStatus.FORBIDDEN,
        });
      assertVersion(entity.version, input.version);
      const parent = await this.requireParent(
        parentId,
        {
          id,
          parentId: entity.parentId,
          businessUnit,
        },
        manager,
        lockedParent,
      );
      const coordinator = await this.requireCoordinator(
        input.coordinatorId,
        businessUnit,
        manager,
      );
      input.code ??= entity.code;
      await ensureCodeAvailable(repository, input.code, id);
      const previousName = entity.name;
      const countryItemId =
        input.countryItemId === undefined
          ? entity.countryItemId
          : input.countryItemId;
      const country = countryItemId
        ? entity.countryItemId === countryItemId
          ? await manager.findOne(BusinessDictionaryItemEntity, {
              where: { id: countryItemId },
              select: { name: true },
            })
          : await requireDictionaryItem(
              manager,
              'country-region',
              countryItemId,
            )
        : null;
      Object.assign(entity, input, {
        id,
        countryItemId: countryItemId ?? null,
        businessUnit,
        parentId: parent?.id ?? null,
        parent,
        name: this.agencyName(input.name, parent),
        updatedBy: actor.id,
      });
      const saved = await repository.save(entity);
      if (saved.name !== previousName) {
        const children = await repository
          .createQueryBuilder('child')
          .where('child.parentId = :id', { id })
          .setLock('pessimistic_write')
          .getMany();
        for (const child of children) {
          child.name = this.agencyName(
            child.name.slice(previousName.length + 1),
            saved,
          );
          child.updatedBy = actor.id;
        }
        if (children.length) await repository.save(children);
      }
      const contacts = await manager
        .getRepository(AgencyContactEntity)
        .findBy({ agencyId: id });
      return this.getResponse(
        saved,
        contacts,
        coordinator.nickname,
        country?.name ?? '',
        await repository.countBy({ parentId: id }),
      );
    });
  }

  async delete(id: string, actorId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(AgencyEntity);
      await requireResourceForUpdate(
        repository,
        id,
        ErrorCode.AGENCY_NOT_FOUND,
      );
      if (await repository.existsBy({ parentId: id }))
        throw new BusinessException({
          code: ErrorCode.RESOURCE_IN_USE,
          message: '请先删除或移出父级下的二级组团社',
          status: HttpStatus.CONFLICT,
        });
      const contacts = manager.getRepository(AgencyContactEntity);
      const active = { agencyId: id, deletedAt: IsNull() };
      await contacts.update(active, { updatedBy: actorId });
      await contacts.softDelete(active);
      await repository.update(id, { updatedBy: actorId });
      await repository.softDelete(id);
    });
  }

  async listContacts(agencyId: string): Promise<AgencyContactResponse[]> {
    await requireResource(this.agencies, agencyId, ErrorCode.AGENCY_NOT_FOUND);
    return (
      await this.contacts.find({
        where: { agencyId },
        order: { createdAt: 'ASC', id: 'ASC' },
      })
    ).map((item) => this.toContactResponse(item));
  }

  async createContact(
    agencyId: string,
    input: CreateAgencyContactDto,
    actorId: string,
    transactionManager?: EntityManager,
  ): Promise<AgencyContactResponse> {
    const create = async (manager: EntityManager) => {
      await requireResource(
        manager.getRepository(AgencyEntity),
        agencyId,
        ErrorCode.AGENCY_NOT_FOUND,
      );
      const repository = manager.getRepository(AgencyContactEntity);
      const nameKey = input.name.toLowerCase();
      if (
        await repository.findOne({
          where: { agencyId, nameKey },
        })
      )
        throw new BusinessException({
          code: ErrorCode.AGENCY_CONTACT_NAME_EXISTS,
          message: '该组团社下已存在同名联系人。',
          status: HttpStatus.CONFLICT,
        });
      return this.toContactResponse(
        await insertResource(
          repository,
          repository.create({
            ...input,
            agencyId,
            nameKey,
            createdBy: actorId,
            updatedBy: actorId,
          }),
        ),
      );
    };
    return transactionManager
      ? create(transactionManager)
      : this.dataSource.transaction(create);
  }

  async updateContact(
    agencyId: string,
    contactId: string,
    input: UpdateAgencyContactDto,
    actorId: string,
  ): Promise<AgencyContactResponse> {
    assertMatchingId(input.id, contactId);
    return this.dataSource.transaction(async (manager) => {
      await requireResource(
        manager.getRepository(AgencyEntity),
        agencyId,
        ErrorCode.AGENCY_NOT_FOUND,
      );
      const repository = manager.getRepository(AgencyContactEntity);
      const entity = await repository.findOne({
        where: { id: contactId, agencyId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!entity)
        throw new BusinessException({
          code: ErrorCode.AGENCY_CONTACT_NOT_FOUND,
          message: '该组团社下找不到所选联系人，请重新选择。',
          status: HttpStatus.NOT_FOUND,
        });
      assertVersion(entity.version, input.version);
      const nameKey = input.name.toLowerCase();
      if (
        await repository.findOne({
          where: { agencyId, nameKey, id: Not(contactId) },
        })
      )
        throw new BusinessException({
          code: ErrorCode.AGENCY_CONTACT_NAME_EXISTS,
          message: '该组团社下已存在同名联系人。',
          status: HttpStatus.CONFLICT,
        });
      Object.assign(entity, input, {
        id: contactId,
        agencyId,
        nameKey,
        updatedBy: actorId,
      });
      return this.toContactResponse(await repository.save(entity));
    });
  }

  async deleteContact(
    agencyId: string,
    contactId: string,
    actorId: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await requireResourceForUpdate(
        manager.getRepository(AgencyEntity),
        agencyId,
        ErrorCode.AGENCY_NOT_FOUND,
      );
      const repository = manager.getRepository(AgencyContactEntity);
      const where = { agencyId, id: contactId };
      const contact = await repository.findOne({
        where,
        lock: { mode: 'pessimistic_write' },
      });
      if (!contact)
        throw new BusinessException({
          code: ErrorCode.AGENCY_CONTACT_NOT_FOUND,
          message: '该组团社下找不到所选联系人，请重新选择。',
          status: HttpStatus.NOT_FOUND,
        });
      await repository.update(where, { updatedBy: actorId });
      await repository.softDelete(where);
    });
  }

  private getResponse(
    entity: AgencyEntity,
    contacts: AgencyContactEntity[],
    coordinatorName: string,
    countryName: string,
    childCount = 0,
  ): AgencyDetailResponse {
    return {
      ...this.toListResponse(entity, coordinatorName, countryName),
      contactCount: contacts.length,
      childCount,
      contacts: contacts.map((item) => this.toContactResponse(item)),
    };
  }
  private toListResponse(
    entity: AgencyEntity,
    coordinatorName: string | null,
    countryName = entity.country?.name ?? '',
  ): AgencyListItemResponse {
    return {
      ...auditResponse(entity),
      businessUnit: entity.businessUnit,
      coordinatorId: entity.coordinatorId,
      coordinatorName,
      parentId: entity.parentId,
      parentName: entity.parent?.name ?? null,
      shortName: entity.parent
        ? entity.name.slice(entity.parent.name.length + 1)
        : entity.name,
      code: entity.code,
      name: entity.name,
      city: entity.city,
      countryItemId: entity.countryItemId,
      countryOrRegion: countryName,
      email: entity.email,
      status: entity.status,
      remark: entity.remark,
      contactCount: Number(
        (entity as AgencyEntity & { contactCount?: number }).contactCount ?? 0,
      ),
      childCount: Number(
        (entity as AgencyEntity & { childCount?: number }).childCount ?? 0,
      ),
    };
  }
  private toContactResponse(
    entity: AgencyContactEntity,
  ): AgencyContactResponse {
    return {
      ...auditResponse(entity),
      agencyId: entity.agencyId,
      name: entity.name,
      phone: entity.phone,
    };
  }
}
