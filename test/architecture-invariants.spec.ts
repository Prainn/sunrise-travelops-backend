import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { DataSource, DataSourceOptions } from 'typeorm';
import { createTypeOrmOptions } from '../src/config/typeorm.config';
import { WebsiteVisitsReader } from '../src/lynx/website-visits-reader';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { PaginationQueryDto } from '../src/common/dto/pagination-query.dto';

jest.mock('../src/app.module', () => ({ AppModule: class {} }));
jest.mock('dotenv', () => ({ config: jest.fn() }));

const database = {
  DATABASE_HOST: 'localhost',
  DATABASE_PORT: '5432',
  DATABASE_USER: 'fixture',
  DATABASE_PASSWORD: 'fixture',
  DATABASE_NAME: 'fixture',
  DATABASE_SSL: 'false',
};

afterEach(() => jest.restoreAllMocks());

it('keeps schema synchronization and automatic migrations off on all three connections', async () => {
  jest.replaceProperty(process, 'env', { ...database });
  const application = createTypeOrmOptions(new ConfigService(database));
  const { default: cli } = await import('../src/database/data-source');
  const reader = new WebsiteVisitsReader(
    new ConfigService({
      LYNX_VISITS_DB_HOST: 'localhost',
      LYNX_VISITS_DB_PASSWORD: 'fixture',
    }),
  );
  let readerOptions: DataSourceOptions | undefined;
  jest.spyOn(DataSource.prototype, 'initialize').mockImplementation(function (
    this: DataSource,
  ) {
    readerOptions = this.options;
    return Promise.reject(new Error('test connection disabled'));
  });
  await expect(reader.connect()).rejects.toThrow();
  expect(readerOptions).toBeDefined();
  for (const options of [application, cli.options, readerOptions!]) {
    expect(options.synchronize).toBe(false);
    expect(options.migrationsRun ?? false).toBe(false);
  }
});

// Inspect only values returned by controller/service methods. Swagger examples, comments
// and intermediate objects are not HTTP envelopes.
it('keeps returned controller and service data free of success envelopes', () => {
  const root = path.resolve(__dirname, '..');
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), (file) =>
    ts.sys.readFile(file),
  );
  const { options } = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    root,
  );
  const files = fs
    .readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(controller|service)\.ts$/.test(file))
    .map((file) => path.join(root, 'src', file));
  const program = ts.createProgram(files, options);
  const checker = program.getTypeChecker();
  const violations: string[] = [];
  function checkReturn(node: ts.Node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) {
      const type = checker.getTypeAtLocation(node.expression);
      const returned = checker.getAwaitedType(type) ?? type;
      for (const item of returned.isUnion() ? returned.types : [returned]) {
        const code = item.getProperty('code');
        if (!code) continue;
        const declaration = code.valueDeclaration;
        const shorthand =
          declaration && ts.isShorthandPropertyAssignment(declaration)
            ? checker.getShorthandAssignmentValueSymbol(declaration)
            : undefined;
        const value =
          declaration && ts.isPropertyAssignment(declaration)
            ? checker.getTypeAtLocation(declaration.initializer)
            : checker.getTypeOfSymbolAtLocation(
                shorthand ?? code,
                node.expression,
              );
        if (!value.isStringLiteral() || value.value !== 'SUCCESS') continue;
        const source = node.getSourceFile();
        violations.push(
          `${path.relative(root, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
        );
      }
    }
    ts.forEachChild(node, checkReturn);
  }
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    for (const statement of source.statements) {
      if (!ts.isClassDeclaration(statement)) continue;
      for (const member of statement.members) {
        if (ts.isMethodDeclaration(member) && member.body)
          checkReturn(member.body);
      }
    }
  }
  expect(violations).toEqual([]);
});

it('registers the global exception filter and validates and transforms requests at bootstrap', async () => {
  const config = new ConfigService({ CORS_ORIGIN: 'https://example.test' });
  const app = {
    get: () => config,
    useLogger: jest.fn(),
    set: jest.fn(),
    setGlobalPrefix: jest.fn(),
    useBodyParser: jest.fn(),
    use: jest.fn(),
    enableCors: jest.fn(),
    enableShutdownHooks: jest.fn(),
    listen: jest.fn(),
    useGlobalPipes: jest.fn<void, ValidationPipe[]>(),
    useGlobalFilters: jest.fn(),
  };
  jest
    .spyOn(NestFactory, 'create')
    .mockResolvedValue(
      app as unknown as Awaited<ReturnType<typeof NestFactory.create>>,
    );
  jest.spyOn(SwaggerModule, 'createDocument').mockImplementation();
  jest.spyOn(SwaggerModule, 'setup').mockImplementation();
  await import('../src/main');
  expect(app.listen).toHaveBeenCalled();
  expect(app.useGlobalFilters.mock.calls.flat()).toContainEqual(
    expect.any(ApiExceptionFilter),
  );
  const pipe = app.useGlobalPipes.mock.calls
    .flat()
    .find((value) => value instanceof ValidationPipe);
  expect(pipe).toBeDefined();
  const query = { type: 'query' as const, metatype: PaginationQueryDto };
  const page = (await pipe!.transform(
    { page: '2' },
    query,
  )) as PaginationQueryDto;
  expect(page).toBeInstanceOf(PaginationQueryDto);
  expect(page.page).toBe(2);
  await expect(pipe!.transform({ unexpected: true }, query)).rejects.toThrow();
});
