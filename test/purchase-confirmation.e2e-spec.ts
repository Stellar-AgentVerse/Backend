import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, getConfigToken } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as StellarSdk from '@stellar/stellar-sdk';
import request from 'supertest';
import { JwtStrategy } from '../src/auth/strategies/jwt.strategy';
import { Asset } from '../src/database/entities';
import {
  Purchase,
  PurchaseStatus,
} from '../src/database/entities/purchase.entity';
import { PurchasesController } from '../src/marketplace/purchases.controller';
import { PurchasesService } from '../src/marketplace/purchases.service';

const SECRET = 'purchase-confirmation-test';
const PASSPHRASE = StellarSdk.Networks.TESTNET;
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER_CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 8));
const ASSET_ID = '550e8400-e29b-41d4-a716-446655440000';
const PURCHASE_ID = 'purchase-1';
const HASH = 'ab'.repeat(32);
const MINUTE = 60_000;

/**
 * Runs the real controller, guard and service. Only the Stellar RPC response
 * and the database are replaced.
 */
describe('Purchase confirmation (e2e)', () => {
  const buyer = StellarSdk.Keypair.random().publicKey();
  const stranger = StellarSdk.Keypair.random().publicKey();
  const rows = new Map<string, Purchase>();
  let app: INestApplication;
  let jwt: JwtService;
  let getTransaction: jest.SpyInstance;

  const envelope = (
    source: string,
    { contractId = CONTRACT_ID, fn = 'buy_prompt', assetId = ASSET_ID } = {},
  ) =>
    new StellarSdk.TransactionBuilder(new StellarSdk.Account(source, '1'), {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: PASSPHRASE,
    })
      .addOperation(
        new StellarSdk.Contract(contractId).call(
          fn,
          StellarSdk.Address.fromString(source).toScVal(),
          StellarSdk.nativeToScVal(assetId, { type: 'string' }),
        ),
      )
      .setTimeout(30)
      .build()
      .toEnvelope();

  const onChain = (source = buyer, closedAt = Date.now()) => ({
    status: 'SUCCESS',
    createdAt: Math.floor(closedAt / 1000),
    envelopeXdr: envelope(source),
  });

  const addPurchase = (overrides: Partial<Purchase> = {}) => {
    const row = {
      id: PURCHASE_ID,
      assetId: ASSET_ID,
      buyerPublicKey: buyer,
      status: PurchaseStatus.PENDING,
      transactionHash: null,
      contractId: CONTRACT_ID,
      networkPassphrase: PASSPHRASE,
      expiresAt: new Date(Date.now() + 30 * MINUTE),
      confirmedAt: null,
      ...overrides,
    } as Purchase;
    rows.set(row.id, row);
  };

  const confirm = (id = PURCHASE_ID, publicKey = buyer) =>
    request(app.getHttpServer())
      .post(`/marketplace/purchases/${id}/confirm`)
      .set('Authorization', `Bearer ${jwt.sign({ publicKey })}`)
      .send({ transactionHash: HASH });

  beforeAll(async () => {
    const purchaseRepo = {
      findOne: ({ where }: { where: Partial<Purchase> }) => {
        const match = [...rows.values()].find((row) =>
          Object.entries(where).every(
            ([key, value]) => row[key as keyof Purchase] === value,
          ),
        );
        return Promise.resolve(match ? { ...match } : null);
      },
      save: (row: Purchase) => {
        rows.set(row.id, { ...row });
        return Promise.resolve(row);
      },
    };
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ jwt: { secret: SECRET } })],
        }),
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: SECRET }),
      ],
      controllers: [PurchasesController],
      providers: [
        JwtStrategy,
        PurchasesService,
        { provide: getRepositoryToken(Purchase), useValue: purchaseRepo },
        { provide: getRepositoryToken(Asset), useValue: {} },
        {
          provide: getConfigToken('soroban'),
          useValue: {
            rpcUrl: 'https://rpc.invalid',
            networkPassphrase: PASSPHRASE,
            contracts: { purchaseContractId: CONTRACT_ID },
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
    await app.init();
    jwt = app.get(JwtService);
  });

  beforeEach(() => {
    rows.clear();
    getTransaction = jest.spyOn(
      StellarSdk.rpc.Server.prototype,
      'getTransaction',
    );
  });

  afterEach(() => getTransaction.mockRestore());
  afterAll(() => app.close());

  describe('existing behavior', () => {
    it('verifies a matching on-chain payment', async () => {
      addPurchase();
      getTransaction.mockResolvedValue(onChain());

      await confirm().expect(200);

      expect(rows.get(PURCHASE_ID)).toMatchObject({
        status: PurchaseStatus.VERIFIED,
        transactionHash: HASH,
      });
    });

    it('rejects a transaction that failed on chain', async () => {
      addPurchase();
      getTransaction.mockResolvedValue({ status: 'FAILED' });

      await confirm().expect(400);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.FAILED);
    });

    it('rejects a payment made by someone else', async () => {
      addPurchase();
      getTransaction.mockResolvedValue(onChain(stranger));

      await confirm().expect(400);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.FAILED);
    });

    it.each([
      ['contract', { contractId: OTHER_CONTRACT_ID }],
      ['function', { fn: 'mint' }],
      ['prompt', { assetId: 'another-prompt' }],
    ])('rejects a payment for a different %s', async (_name, overrides) => {
      addPurchase();
      getTransaction.mockResolvedValue({
        ...onChain(),
        envelopeXdr: envelope(buyer, overrides),
      });

      await confirm().expect(400);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.FAILED);
    });

    it('rejects a hash that already settled another purchase', async () => {
      addPurchase();
      addPurchase({
        id: 'settled',
        status: PurchaseStatus.VERIFIED,
        transactionHash: HASH,
      });

      await confirm().expect(409);
    });

    it('expires an unpaid purchase', async () => {
      addPurchase({ expiresAt: new Date(Date.now() - MINUTE) });
      getTransaction.mockResolvedValue({ status: 'NOT_FOUND' });

      const response = await confirm().expect(400);

      expect(response.text).toContain('expired');
      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.EXPIRED);
    });

    it('expires a purchase paid after the deadline', async () => {
      addPurchase({ expiresAt: new Date(Date.now() - 5 * MINUTE) });
      getTransaction.mockResolvedValue(onChain());

      await confirm().expect(400);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.EXPIRED);
    });
  });

  describe('a paid purchase stays recoverable', () => {
    it.each([
      ['RPC is unavailable', () => Promise.reject(new Error('timeout'))],
      [
        'the transaction is not visible yet',
        () => Promise.resolve({ status: 'NOT_FOUND' }),
      ],
    ])('can be retried when %s', async (_name, lookup) => {
      addPurchase();
      getTransaction.mockImplementationOnce(lookup);

      await confirm().expect(503);
      expect(rows.get(PURCHASE_ID)).toMatchObject({
        status: PurchaseStatus.PENDING,
        transactionHash: null,
      });

      getTransaction.mockResolvedValue(onChain());
      await confirm().expect(200);
    });

    it('does not expire while RPC is unavailable', async () => {
      addPurchase({ expiresAt: new Date(Date.now() - MINUTE) });
      getTransaction.mockRejectedValue(new Error('timeout'));

      await confirm().expect(503);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.PENDING);
    });

    it('accepts a late confirmation of an on-time payment', async () => {
      addPurchase({ expiresAt: new Date(Date.now() - MINUTE) });
      getTransaction.mockResolvedValue(onChain(buyer, Date.now() - 5 * MINUTE));

      await confirm().expect(200);

      expect(rows.get(PURCHASE_ID)?.status).toBe(PurchaseStatus.VERIFIED);
    });

    it('cannot be blocked by a stranger submitting its hash', async () => {
      addPurchase();
      addPurchase({ id: 'stranger-purchase', buyerPublicKey: stranger });
      getTransaction.mockResolvedValue(onChain());

      await confirm('stranger-purchase', stranger).expect(400);

      await confirm().expect(200);
    });
  });
});
