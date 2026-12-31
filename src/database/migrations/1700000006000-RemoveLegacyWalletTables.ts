import { MigrationInterface, QueryRunner } from 'typeorm';

export class RemoveLegacyWalletTables1700000006000 implements MigrationInterface {
  name = 'RemoveLegacyWalletTables1700000006000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // The indexer table existed only on databases provisioned by synchronization.
    await queryRunner.query('DROP TABLE IF EXISTS "token_transactions"');
    await queryRunner.query('DROP TABLE "wallet_transactions"');
    await queryRunner.query('DROP TABLE "credit_packages"');
    await queryRunner.query('DROP TABLE "wallets"');
    await queryRunner.query('DROP TYPE "transaction_type_enum"');
  }

  // Restore the schema only. Recover historical rows from a backup.
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "transaction_type_enum" AS ENUM ('PURCHASE', 'INCOME', 'FEE', 'REFILL')`,
    );
    await queryRunner.query(`
      CREATE TABLE "wallets" (
        "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "userPublicKey" varchar(56) NOT NULL UNIQUE,
        "credits" numeric(20,2) NOT NULL DEFAULT 0,
        "xlmBalance" numeric(20,7) NOT NULL DEFAULT 0,
        "monthlyUsage" numeric(5,2) NOT NULL DEFAULT 0,
        "monthlyAllocation" numeric(5,2) NOT NULL DEFAULT 100,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_wallets_userPublicKey" ON "wallets" ("userPublicKey")`,
    );

    await queryRunner.query(`
      CREATE TABLE "credit_packages" (
        "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "name" varchar(100) NOT NULL,
        "slug" varchar(100) NOT NULL UNIQUE,
        "description" varchar(500) NOT NULL DEFAULT '',
        "icon" varchar(64) NOT NULL,
        "credits" integer NOT NULL,
        "price" numeric(20,2) NOT NULL,
        "originalPrice" numeric(20,2),
        "features" jsonb,
        "popular" boolean NOT NULL DEFAULT false,
        "sortOrder" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE "wallet_transactions" (
        "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "walletId" uuid NOT NULL,
        "type" "transaction_type_enum" NOT NULL,
        "description" varchar(300) NOT NULL,
        "txid" varchar(100) NOT NULL DEFAULT '',
        "amount" numeric(20,2) NOT NULL,
        "currency" varchar(20) NOT NULL DEFAULT 'Credits',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "FK_wallet_transactions_wallet" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_wallet_transactions_wallet_created" ON "wallet_transactions" ("walletId", "createdAt")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_wallet_transactions_walletId" ON "wallet_transactions" ("walletId")`,
    );

    await queryRunner.query(`
      CREATE TABLE "token_transactions" (
        "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        "wallet" varchar(56) NOT NULL,
        "amount" numeric(20,2) NOT NULL,
        "promptId" varchar,
        "metadata" jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(
      'CREATE INDEX "IDX_token_transactions_wallet_created" ON "token_transactions" ("wallet", "createdAt")',
    );
  }
}
