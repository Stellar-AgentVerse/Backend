import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { seedDatabase } from './seed';
import {
  Asset,
  AssetCapability,
  AssetMetric,
  ActivityLog,
  AssetSpec,
  AssetWorkflowStep,
  AssetType,
  Tag,
} from './entities';

describe('seedDatabase', () => {
  const originalRandom = Math.random;
  const originalNow = Date.now;

  const createRepo = () => ({
    count: jest.fn(),
    save: jest.fn(),
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    jest.spyOn(Date, 'now').mockReturnValue(1700000000000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Math.random = originalRandom;
    Date.now = originalNow;
  });

  it('skips seeding when tags already exist', async () => {
    const tagRepo = createRepo();
    tagRepo.count.mockResolvedValue(1);
    const dataSource = {
      getRepository: jest.fn().mockReturnValue(tagRepo),
    } as unknown as DataSource;

    await expect(seedDatabase(dataSource)).resolves.toBeUndefined();

    expect(tagRepo.count).toHaveBeenCalledTimes(1);
    expect(tagRepo.save).not.toHaveBeenCalled();
    expect(dataSource.getRepository).toHaveBeenCalledTimes(1);
  });

  it('skips seeding when data source is not initialized', async () => {
    const dataSource = {
      isInitialized: false,
      getRepository: jest.fn(),
    } as unknown as DataSource;

    await expect(seedDatabase(dataSource)).resolves.toBeUndefined();

    expect(dataSource.getRepository).not.toHaveBeenCalled();
  });

  it('seeds tags, assets, metrics and logs when empty', async () => {
    const tagRepo = createRepo();
    const assetRepo = createRepo();
    const metricRepo = createRepo();
    const capabilityRepo = createRepo();
    const workflowRepo = createRepo();
    const specRepo = createRepo();
    const logRepo = createRepo();

    tagRepo.count.mockResolvedValue(0);
    tagRepo.save.mockResolvedValue([]);
    assetRepo.save.mockImplementation(async (items: Asset[]) =>
      items.map((item, index) => ({ ...item, id: `asset-${index + 1}` } as Asset)),
    );
    metricRepo.save.mockResolvedValue([]);
    capabilityRepo.save.mockResolvedValue([]);
    workflowRepo.save.mockResolvedValue([]);
    specRepo.save.mockResolvedValue([]);
    logRepo.save.mockResolvedValue([]);

    const repositories = [
      tagRepo,
      assetRepo,
      metricRepo,
      capabilityRepo,
      workflowRepo,
      specRepo,
      logRepo,
    ];

    const dataSource = {
      getRepository: jest.fn().mockImplementation((entity: unknown) => {
        if (entity === Tag) return tagRepo;
        if (entity === Asset) return assetRepo;
        if (entity === AssetMetric) return metricRepo;
        if (entity === AssetCapability) return capabilityRepo;
        if (entity === AssetWorkflowStep) return workflowRepo;
        if (entity === AssetSpec) return specRepo;
        if (entity === ActivityLog) return logRepo;
        return repositories[0];
      }),
    } as unknown as DataSource;

    await expect(seedDatabase(dataSource)).resolves.toBeUndefined();

    expect(tagRepo.count).toHaveBeenCalledTimes(1);
    expect(tagRepo.save).toHaveBeenCalledWith([
      { name: 'beta', slug: 'beta' },
      { name: 'stable', slug: 'stable' },
      { name: 'experimental', slug: 'experimental' },
      { name: 'deprecated', slug: 'deprecated' },
      { name: 'featured', slug: 'featured' },
    ]);
    expect(assetRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ slug: 'aura-7-research-intel', type: AssetType.AGENT }),
    ]));
    expect(metricRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ assetId: 'asset-1', executions: 3000, revenue: 26000, activeUsers: 500, rating: 4.25, reliability: 97.5 }),
    ]));
    expect(capabilityRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ assetId: 'asset-11', title: 'Deep Research' }),
      expect.objectContaining({ assetId: 'asset-11', title: 'Semantic Synthesis' }),
    ]));
    expect(workflowRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ assetId: 'asset-11', stepOrder: 1 }),
      expect.objectContaining({ assetId: 'asset-11', stepOrder: 3 }),
    ]));
    expect(specRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ assetId: 'asset-11', parameter: 'Model Architecture' }),
      expect.objectContaining({ assetId: 'asset-11', parameter: 'Output Formats' }),
    ]));
    expect(logRepo.save).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ event: 'Execution Success', asset: 'CYBERORACLE-V2' }),
      expect.objectContaining({ event: 'Model Update', asset: 'AURA-7-RESEARCH-INTEL' }),
    ]));
  });
});
