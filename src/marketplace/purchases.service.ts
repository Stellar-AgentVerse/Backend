import {
  Injectable,
  Logger,
  OnModuleInit,
  Inject,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as StellarSdk from '@stellar/stellar-sdk';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { sorobanConfig } from '../tokens/config/soroban.config';
import { Asset, AssetType } from '../database/entities';
import { Purchase, PurchaseStatus } from '../database/entities/purchase.entity';
import { PurchaseIntentDto } from './dto/purchase-intent.dto';
import { PurchaseAccessDto } from './dto/purchase-access.dto';

type TransactionCheck =
  | { status: 'valid'; settledAt: Date }
  | { status: 'invalid' }
  | { status: 'not_found' };

@Injectable()
export class PurchasesService implements OnModuleInit {
  private readonly logger = new Logger(PurchasesService.name);

  private readonly MOCK_MODE: boolean;

  constructor(
    @InjectRepository(Purchase)
    private readonly purchaseRepo: Repository<Purchase>,
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @Inject(sorobanConfig.KEY)
    private readonly sorobanConfig: {
      network: string;
      rpcUrl: string;
      networkPassphrase: string;
      contracts: {
        tokenMint: string;
        tokenSale: string;
        purchaseContractId: string;
      };
      adminSecretKey: string;
    },
  ) {
    this.MOCK_MODE =
      process.env.NODE_ENV === 'test' &&
      (!this.sorobanConfig.contracts.purchaseContractId ||
        this.sorobanConfig.contracts.purchaseContractId.includes(
          'PLACEHOLDER',
        ));
  }

  onModuleInit() {
    if (this.MOCK_MODE) {
      this.logger.warn(
        'SOROBAN_MARKETPLACE_CONTRACT_ID not configured — running in mock mode. Purchases will not be verified on Testnet.',
      );
    } else {
      this.logger.log(
        `Marketplace contract: ${this.sorobanConfig.contracts.purchaseContractId}`,
      );
    }
  }

  async createIntent(
    assetId: string,
    buyerPublicKey: string,
    idempotencyKey?: string,
  ): Promise<PurchaseIntentDto> {
    const asset = await this.assetRepo.findOne({ where: { id: assetId } });
    if (!asset) {
      throw new NotFoundException(`Asset ${assetId} not found`);
    }
    if (asset.status !== 'PUBLISHED') {
      throw new BadRequestException(`Asset ${assetId} is not published`);
    }
    if (asset.type !== AssetType.PROMPT) {
      throw new BadRequestException(
        `Purchase is only supported for PROMPT assets at this time`,
      );
    }

    const key = idempotencyKey ?? randomUUID();
    const existing = await this.purchaseRepo.findOne({
      where: { buyerPublicKey, idempotencyKey: key },
    });
    if (existing) {
      if (existing.assetId !== assetId) {
        throw new ConflictException(
          'Idempotency key is already bound to another asset',
        );
      }
      if (existing.status === PurchaseStatus.VERIFIED) {
        throw new ConflictException('Purchase already completed');
      }
      return this.toIntentDto(existing, asset.id);
    }

    const amount = Number(asset.price);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new BadRequestException(
        'PROMPT price must be a positive integer token amount',
      );
    }
    const contractId =
      this.sorobanConfig.contracts.purchaseContractId || 'MOCK_CONTRACT';
    const networkPassphrase = this.sorobanConfig.networkPassphrase;
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    const unsignedXdr = await this.buildUnsignedXdr(
      buyerPublicKey,
      contractId,
      asset.id,
    );

    const purchase = this.purchaseRepo.create({
      id: randomUUID(),
      assetId,
      buyerPublicKey,
      status: PurchaseStatus.PENDING,
      idempotencyKey: key,
      transactionHash: null,
      contractId,
      networkPassphrase,
      amount,
      expiresAt,
      confirmedAt: null,
    });

    const saved = await this.purchaseRepo.save(purchase);
    this.logger.log(
      `Purchase intent created: ${saved.id} for asset ${assetId} by ${buyerPublicKey}`,
    );

    return {
      purchaseId: saved.id,
      unsignedXdr,
      expiresAt: saved.expiresAt,
      contractId: saved.contractId,
      networkPassphrase: saved.networkPassphrase,
      assetId: saved.assetId,
      amount: saved.amount,
      idempotencyKey: saved.idempotencyKey,
    };
  }

  async confirm(
    purchaseId: string,
    transactionHash: string,
    buyerPublicKey: string,
  ): Promise<{ purchaseId: string; status: PurchaseStatus }> {
    const purchase = await this.purchaseRepo.findOne({
      where: { id: purchaseId },
    });
    if (!purchase) {
      throw new NotFoundException(`Purchase ${purchaseId} not found`);
    }
    if (purchase.status !== PurchaseStatus.PENDING) {
      throw new ConflictException(
        `Purchase is already ${purchase.status.toLowerCase()}`,
      );
    }
    if (purchase.buyerPublicKey !== buyerPublicKey) {
      throw new UnauthorizedException('Purchase does not belong to this user');
    }

    const duplicateHash = await this.purchaseRepo.findOne({
      where: { transactionHash },
    });
    if (duplicateHash) {
      throw new ConflictException('Transaction hash has already been used');
    }

    const check = await this.verifyTransaction(
      transactionHash,
      buyerPublicKey,
      purchase.contractId,
      purchase.assetId,
      purchase.networkPassphrase,
    );

    // The payment must settle before the deadline, but may be confirmed later.
    const settledAt = check.status === 'valid' ? check.settledAt : new Date();
    if (settledAt > purchase.expiresAt) {
      purchase.status = PurchaseStatus.EXPIRED;
      await this.purchaseRepo.save(purchase);
      throw new BadRequestException('Purchase intent has expired');
    }
    if (check.status === 'not_found') {
      throw new ServiceUnavailableException(
        'Transaction is not visible on the network yet; try again',
      );
    }
    if (check.status === 'invalid') {
      // Do not store the hash: it may belong to another buyer's payment, and
      // the unique index would stop that buyer from confirming it.
      purchase.status = PurchaseStatus.FAILED;
      await this.purchaseRepo.save(purchase);
      throw new BadRequestException('Transaction verification failed');
    }

    purchase.status = PurchaseStatus.VERIFIED;
    purchase.transactionHash = transactionHash;
    purchase.confirmedAt = new Date();
    await this.purchaseRepo.save(purchase);

    this.logger.log(
      `Purchase ${purchaseId} confirmed with tx ${transactionHash}`,
    );

    return { purchaseId: purchase.id, status: purchase.status };
  }

  async getAccess(
    purchaseId: string,
    requesterPublicKey: string,
  ): Promise<PurchaseAccessDto> {
    const purchase = await this.purchaseRepo.findOne({
      where: { id: purchaseId },
    });
    if (!purchase) {
      throw new NotFoundException(`Purchase ${purchaseId} not found`);
    }
    if (purchase.buyerPublicKey !== requesterPublicKey) {
      throw new UnauthorizedException('Access denied: not the purchase owner');
    }
    if (purchase.status !== PurchaseStatus.VERIFIED) {
      throw new BadRequestException(
        `Purchase is not verified (status: ${purchase.status.toLowerCase()})`,
      );
    }

    return {
      purchaseId: purchase.id,
      assetId: purchase.assetId,
      deliveryReference: `asset://${purchase.assetId}/purchase/${purchase.id}`,
      purchasedAt: purchase.confirmedAt!,
    };
  }

  private async buildUnsignedXdr(
    buyerPublicKey: string,
    contractId: string,
    promptId: string,
  ): Promise<string> {
    if (this.MOCK_MODE) {
      return `AAAAAgAAAAB...mock-unsigned-xdr-for-buy_prompt-${promptId.slice(0, 8)}...`;
    }

    const rpc = new StellarSdk.rpc.Server(this.sorobanConfig.rpcUrl);
    const account = await rpc.getAccount(buyerPublicKey);

    const contract = new StellarSdk.Contract(contractId);
    const tx = new StellarSdk.TransactionBuilder(account, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: this.sorobanConfig.networkPassphrase,
    })
      .addOperation(
        contract.call(
          'buy_prompt',
          StellarSdk.Address.fromString(buyerPublicKey).toScVal(),
          StellarSdk.nativeToScVal(promptId, { type: 'string' }),
        ),
      )
      .setTimeout(30)
      .build();

    const simResult = await rpc.simulateTransaction(tx);
    const assembled = StellarSdk.rpc.assembleTransaction(tx, simResult).build();
    return assembled.toEnvelope().toXDR('base64');
  }

  /**
   * Checks a payment against the purchase. Throws when the network cannot be
   * reached, because that says nothing about whether the buyer paid.
   */
  private async verifyTransaction(
    transactionHash: string,
    expectedBuyer: string,
    expectedContractId: string,
    expectedPromptId: string,
    expectedNetworkPassphrase: string,
  ): Promise<TransactionCheck> {
    if (this.MOCK_MODE) {
      this.logger.log(
        `Mock verifying tx ${transactionHash} for buyer ${expectedBuyer}`,
      );
      return { status: 'valid', settledAt: new Date() };
    }

    let response: StellarSdk.rpc.Api.GetTransactionResponse;
    try {
      const rpc = new StellarSdk.rpc.Server(this.sorobanConfig.rpcUrl);
      response = await rpc.getTransaction(transactionHash);
    } catch (err) {
      this.logger.error(
        `Transaction lookup failed for ${transactionHash}: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        'Transaction could not be checked right now; try again',
      );
    }

    if (response.status === StellarSdk.rpc.Api.GetTransactionStatus.NOT_FOUND) {
      return { status: 'not_found' };
    }
    if (response.status !== StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) {
      this.logger.warn(
        `Transaction ${transactionHash} status: ${response.status}`,
      );
      return { status: 'invalid' };
    }

    try {
      const mismatch = this.findPaymentMismatch(
        new StellarSdk.Transaction(
          response.envelopeXdr,
          expectedNetworkPassphrase,
        ),
        expectedBuyer,
        expectedContractId,
        expectedPromptId,
      );
      if (mismatch) {
        this.logger.warn(`Transaction ${transactionHash}: ${mismatch}`);
        return { status: 'invalid' };
      }
    } catch (err) {
      this.logger.warn(
        `Transaction ${transactionHash} is not a readable payment: ${(err as Error).message}`,
      );
      return { status: 'invalid' };
    }

    return {
      status: 'valid',
      settledAt: new Date(Number(response.createdAt) * 1000),
    };
  }

  /** Returns why the transaction does not pay for this purchase, or null. */
  private findPaymentMismatch(
    tx: StellarSdk.Transaction,
    expectedBuyer: string,
    expectedContractId: string,
    expectedPromptId: string,
  ): string | null {
    if (tx.source !== expectedBuyer) return 'source is not the buyer';

    const op = tx.operations[0];
    if (
      op?.type !== 'invokeHostFunction' ||
      op.func.switch() !==
        StellarSdk.xdr.HostFunctionType.hostFunctionTypeInvokeContract()
    ) {
      return 'operation is not a contract invocation';
    }

    const invocation = op.func.invokeContract();
    if (invocation.functionName().toString() !== 'buy_prompt') {
      return 'function is not buy_prompt';
    }

    const contractId = StellarSdk.Address.fromScAddress(
      invocation.contractAddress(),
    ).toString();
    if (contractId !== expectedContractId) {
      return 'contract does not match the purchase';
    }

    const args = invocation.args();
    if (
      args.length !== 2 ||
      StellarSdk.scValToNative(args[0]) !== expectedBuyer ||
      StellarSdk.scValToNative(args[1]) !== expectedPromptId
    ) {
      return 'arguments do not match the purchase';
    }
    return null;
  }

  private async toIntentDto(
    purchase: Purchase,
    promptId: string,
  ): Promise<PurchaseIntentDto> {
    return {
      purchaseId: purchase.id,
      unsignedXdr: await this.buildUnsignedXdr(
        purchase.buyerPublicKey,
        purchase.contractId,
        promptId,
      ),
      expiresAt: purchase.expiresAt,
      contractId: purchase.contractId,
      networkPassphrase: purchase.networkPassphrase,
      assetId: purchase.assetId,
      amount: purchase.amount,
      idempotencyKey: purchase.idempotencyKey,
    };
  }
}
