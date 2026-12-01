/**
 * End-to-end checks for signing up, selling, buying and moderating.
 *
 * Runs the real app against local Postgres and Redis, in a separate database
 * schema (`e2e`) and Redis database (15). Stripe, Cloudinary, search and SMS
 * are replaced with in-memory stand-ins, so nothing leaves the machine.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { prepareE2eEnvironment } from './e2e-env';

prepareE2eEnvironment();

// Loaded after the environment is set: configuration is read on import.
/* eslint-disable @typescript-eslint/no-var-requires */
const { AppModule } = require('../src/app.module');
const { configureApp } = require('../src/common/configure-app');
const { HttpThrottlerGuard } = require('../src/common/guards/http-throttler.guard');
const { PrismaService } = require('../src/prisma/prisma.service');
const { OTP_DELIVERY } = require('../src/modules/auth/otp/otp-delivery.interface');
const { PAYMENT_PROVIDER } = require('../src/modules/payments/payment-provider.interface');
const { IMAGE_STORAGE } = require('../src/modules/listings/storage/image-storage.interface');
const { SEARCH_PROVIDER } = require('../src/modules/search/search-provider.interface');
const { SearchSyncService } = require('../src/modules/search/search-sync.service');
const { SearchSyncWorker } = require('../src/modules/search/search-sync.worker');
const { WalletService } = require('../src/modules/wallet/wallet.service');
const { OrdersService } = require('../src/modules/orders/orders.service');
const {
  PaymentProviderException,
  PaymentRejectedException,
} = require('../src/modules/payments/payments.errors');

const bcrypt = require('bcrypt');

const codes = new Map<string, string>();
const sessions = new Map<string, Record<string, unknown>>();

/** What the stand-in payment provider has done, and how it should behave next. */
const transfers = new Map<string, number>();
const refunds: string[] = [];
let payoutMode: 'ok' | 'refuse' | 'lost' | 'sent-but-lost' = 'ok';
let refundMode: 'ok' | 'refuse' | 'lost' = 'ok';

const payments = {
  async createCheckoutSession(input: {
    orderId: string;
    items: Array<{ amountAed: { toString(): string } }>;
    expiresAt: Date;
  }) {
    const sessionId = `cs_test_${input.orderId}`;
    const url = `https://checkout.test/${sessionId}`;
    const total = input.items.reduce((sum, i) => sum + Number(i.amountAed.toString()), 0);
    sessions.set(sessionId, {
      id: sessionId,
      status: 'open',
      paymentStatus: 'unpaid',
      url,
      expiresAt: input.expiresAt,
      paymentIntentId: `pi_${input.orderId}`,
      amountTotalFils: Math.round(total * 100),
      currency: 'aed',
      orderId: input.orderId,
    });
    return { sessionId, url, expiresAt: input.expiresAt };
  },
  async retrieveCheckoutSession(id: string) {
    return sessions.get(id);
  },
  async expireCheckoutSession() {},
  async refundPaymentIntent(intent: string) {
    if (refundMode === 'refuse') throw new PaymentRejectedException();
    if (refundMode === 'lost') throw new PaymentProviderException();
    refunds.push(intent);
  },
  async createConnectOnboardingLink(input: { userId: string }) {
    return { stripeAccountId: `acct_${input.userId}`, onboardingUrl: 'https://connect.test' };
  },
  async createPayout({ reference }: { reference: string }) {
    if (payoutMode === 'refuse') throw new PaymentRejectedException();
    if (payoutMode === 'lost') throw new PaymentProviderException();
    // Like Stripe: the same reference never makes a second transfer.
    transfers.set(reference, 1);
    if (payoutMode === 'sent-but-lost') throw new PaymentProviderException();
    return { id: `tr_${reference}` };
  },
  async findPayout(reference: string) {
    return transfers.has(reference) ? { id: `tr_${reference}` } : null;
  },
  constructWebhookEvent() {
    throw new Error('not used');
  },
};

describe('Repose API (end to end)', () => {
  let app: INestApplication;
  let prisma: InstanceType<typeof PrismaService>;

  // Unique per run, so earlier runs' rows never collide.
  const run = Date.now().toString().slice(-7);
  const password = 'testpass123';

  const api = () => request(app.getHttpServer());
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const url = (path: string) => `/api/v1${path}`;

  let sellerToken: string;
  let sellerId: string;
  let buyerToken: string;
  let adminToken: string;
  let categoryId: string;
  let listingId: string;
  let orderId: string;

  /** Signs up with a phone number and confirms the texted code. */
  async function signUp(phone: string, fullName: string) {
    await api()
      .post(url('/auth/signup'))
      .send({ phone, fullName, password })
      .expect(201);
    const res = await api()
      .post(url('/auth/otp/verify'))
      .send({ phone, code: codes.get(phone), purpose: 'SIGNUP' })
      .expect(200);
    return {
      token: res.body.data.accessToken as string,
      id: res.body.data.user.id as string,
    };
  }

  async function staffLogin(email: string, secret = password) {
    const res = await api()
      .post(url('/admin/auth/login'))
      .send({ email, password: secret })
      .expect(200);
    return res.body.data.accessToken as string;
  }

  /** Puts an employee straight into the database and signs them in. */
  async function makeStaff(prefix: string, roleName: string) {
    const email = `${prefix}-${run}@staff.test`;
    const role = await prisma.staffRole.findFirstOrThrow({
      where: { name: roleName },
    });
    const staff = await prisma.staff.create({
      data: {
        email,
        fullName: `${roleName} ${run}`,
        roleId: role.id,
        passwordHash: await bcrypt.hash(password, 4),
        mustChangePassword: false,
      },
    });
    return { id: staff.id as string, email, token: await staffLogin(email) };
  }

  async function createLiveListing(title: string) {
    const draft = await api()
      .post(url('/listings'))
      .set(as(sellerToken))
      .send({ categoryId })
      .expect(201);
    const id = draft.body.data.id as string;
    await api()
      .patch(url(`/listings/${id}`))
      .set(as(sellerToken))
      .send({ title, condition: 'VERY_GOOD', priceAed: '100' })
      .expect(200);
    await api()
      .post(url(`/listings/${id}/photos`))
      .set(as(sellerToken))
      .send({ images: [{ url: `https://images.test/listings/${id}/1.jpg`, sortOrder: 0 }] })
      .expect(200);
    await api()
      .patch(url(`/listings/${id}/publish`))
      .set(as(sellerToken))
      .send({ condition: 'VERY_GOOD', priceAed: '100' })
      .expect(200);
    return id;
  }

  async function notifications(token: string) {
    const res = await api().get(url('/notifications')).set(as(token)).expect(200);
    return {
      titles: res.body.data.map((n: { title: string }) => n.title) as string[],
      unread: res.body.meta.unreadCount as number,
    };
  }

  beforeAll(async () => {
    jest.spyOn(HttpThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OTP_DELIVERY)
      .useValue({
        async sendOtp(phone: string, code: string) {
          codes.set(phone, code);
        },
      })
      .overrideProvider(PAYMENT_PROVIDER)
      .useValue(payments)
      .overrideProvider(IMAGE_STORAGE)
      .useValue({ createSignedUpload: () => ({}), isValidUrl: () => true })
      .overrideProvider(SEARCH_PROVIDER)
      .useValue({
        async ensureIndex() {},
        async upsert() {},
        async remove() {},
        async search() {
          return { hits: [], estimatedTotal: 0 };
        },
      })
      .overrideProvider(SearchSyncService)
      .useValue({ async enqueue() {} })
      .overrideProvider(SearchSyncWorker)
      .useValue({})
      .compile();

    app = moduleRef.createNestApplication({ rawBody: true, logger: false });
    configureApp(app);
    await app.init();
    prisma = app.get(PrismaService);

    const category = await prisma.category.upsert({
      where: { slug: 'e2e-bags' },
      create: { name: 'E2E bags', slug: 'e2e-bags', sortOrder: 99, isActive: true },
      update: {},
    });
    categoryId = category.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('signing up', () => {
    it('creates an account once the phone code is confirmed', async () => {
      const seller = await signUp(`+97150${run}`, 'Sample Seller');
      sellerToken = seller.token;
      sellerId = seller.id;

      const me = await api().get(url('/users/me')).set(as(sellerToken)).expect(200);
      expect(me.body.data.fullName).toBe('Sample Seller');
    });

    it('lets the account log in with its password', async () => {
      const res = await api()
        .post(url('/auth/login'))
        .send({ identifier: `+97150${run}`, password })
        .expect(200);
      expect(res.body.data.accessToken).toBeTruthy();
    });

    it('refuses a wrong password', async () => {
      await api()
        .post(url('/auth/login'))
        .send({ identifier: `+97150${run}`, password: 'wrongpass123' })
        .expect(401);
    });

    it('refuses a phone number that is already registered', async () => {
      const res = await api()
        .post(url('/auth/signup'))
        .send({ phone: `+97150${run}`, fullName: 'Someone Else', password })
        .expect(409);
      expect(res.body.error.errorCode).toBeTruthy();
    });
  });

  describe('selling', () => {
    it('does not publish a listing that has no photo', async () => {
      const draft = await api()
        .post(url('/listings'))
        .set(as(sellerToken))
        .send({ categoryId })
        .expect(201);
      const res = await api()
        .patch(url(`/listings/${draft.body.data.id}/publish`))
        .set(as(sellerToken))
        .send({ condition: 'GOOD', priceAed: '50' })
        .expect(422);
      expect(res.body.error.errorCode).toBe('LISTING_MISSING_PHOTOS');
    });

    it('publishes a listing that anyone can then see', async () => {
      listingId = await createLiveListing('E2E tote');
      const res = await api().get(url(`/listings/${listingId}`)).expect(200);
      expect(res.body.data.status).toBe('ACTIVE');
    });

    it('includes the listing in the sitemap feed', async () => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const res: request.Response = await api()
          .get(url(`/listings/sitemap?limit=1000${cursor ? `&cursor=${cursor}` : ''}`))
          .expect(200);
        ids.push(...res.body.data.map((l: { id: string }) => l.id));
        cursor = res.body.meta.nextCursor;
      } while (cursor);
      expect(ids).toContain(listingId);
    });
  });

  describe('buying', () => {
    it('takes a buyer from checkout to a paid order', async () => {
      buyerToken = (await signUp(`+97155${run}`, 'Sample Buyer')).token;
      const address = await api()
        .post(url('/addresses'))
        .set(as(buyerToken))
        .send({ line1: '1 Test Street', city: 'Dubai', emirate: 'Dubai' })
        .expect(201);

      const order = await api()
        .post(url('/orders'))
        .set(as(buyerToken))
        .send({ listingIds: [listingId], addressId: address.body.data.id })
        .expect(201);
      orderId = order.body.data.orderId ?? order.body.data.id;
      expect(order.body.data.checkoutUrl).toContain('https://checkout.test/');

      // The buyer pays on the hosted page; the app then asks the provider.
      const session = sessions.get(`cs_test_${orderId}`)!;
      session.status = 'complete';
      session.paymentStatus = 'paid';
      const synced = await api()
        .post(url(`/payments/orders/${orderId}/sync`))
        .set(as(buyerToken))
        .expect(200);
      expect(synced.body.data.status).toBe('PAID_HELD');

      const listing = await api().get(url(`/listings/${listingId}`)).expect(200);
      expect(listing.body.data.status).toBe('SOLD');
      expect((await notifications(sellerToken)).titles).toContain('Item sold');
    });

    it('releases 90% to the seller after shipping and receipt', async () => {
      await api().post(url('/wallet/onboard')).set(as(sellerToken)).expect((res) => {
        if (res.status >= 300) throw new Error(`onboard failed: ${res.status}`);
      });
      await prisma.sellerWallet.update({
        where: { userId: sellerId },
        data: { onboardingComplete: true },
      });

      await api()
        .patch(url(`/orders/${orderId}/ship`))
        .set(as(sellerToken))
        .send({ courierName: 'Aramex', trackingNumber: 'E2E123' })
        .expect(200);
      const done = await api()
        .patch(url(`/orders/${orderId}/confirm-receipt`))
        .set(as(buyerToken))
        .expect(200);
      expect(done.body.data.status).toBe('RELEASED');

      const entries = await prisma.walletTransaction.findMany({
        where: { wallet: { userId: sellerId } },
      });
      expect(entries.map((e: { amountAed: unknown }) => Number(e.amountAed))).toContain(90);
    });

    it('tells the seller about a new review', async () => {
      await api()
        .post(url(`/orders/${orderId}/review`))
        .set(as(buyerToken))
        .send({ rating: 5, comment: 'As described.' })
        .expect(201);
      expect((await notifications(sellerToken)).titles).toContain('New review');
    });

    it('marks every notification as read at once', async () => {
      await api().patch(url('/notifications/read-all')).set(as(sellerToken)).expect(204);
      expect((await notifications(sellerToken)).unread).toBe(0);
    });
  });

  describe('chat', () => {
    it('lists a conversation with its listing and latest message', async () => {
      const id = await createLiveListing('E2E bag for chat');
      const conversation = await api()
        .post(url('/conversations'))
        .set(as(buyerToken))
        .send({ listingId: id })
        .expect(201);
      await api()
        .post(url(`/conversations/${conversation.body.data.id}/messages`))
        .set(as(buyerToken))
        .send({ body: 'Is this still available?' })
        .expect(201);

      const res = await api().get(url('/conversations')).set(as(sellerToken)).expect(200);
      const row = res.body.data.find(
        (c: { id: string }) => c.id === conversation.body.data.id,
      );
      expect(row.listing).toMatchObject({
        priceAed: '100.00',
        status: 'ACTIVE',
        sellerId,
      });
      expect(row.lastMessage.body).toBe('Is this still available?');
      expect(row.lastMessage.senderId).not.toBe(sellerId);
      expect(row.unreadCount).toBe(1);
    });
  });

  describe('problems and moderation', () => {
    beforeAll(async () => {
      adminToken = (await makeStaff('mod', 'Super Admin')).token;
    });

    it('alerts the seller and shows staff the dispute', async () => {
      const second = await createLiveListing('E2E scarf');
      const address = await api().get(url('/addresses')).set(as(buyerToken)).expect(200);
      const order = await api()
        .post(url('/orders'))
        .set(as(buyerToken))
        .send({ listingIds: [second], addressId: address.body.data[0].id })
        .expect(201);
      const id = order.body.data.orderId ?? order.body.data.id;
      const session = sessions.get(`cs_test_${id}`)!;
      session.status = 'complete';
      session.paymentStatus = 'paid';
      await api().post(url(`/payments/orders/${id}/sync`)).set(as(buyerToken)).expect(200);

      await api()
        .post(url(`/orders/${id}/dispute`))
        .set(as(buyerToken))
        .send({ reason: 'ITEM_NOT_AS_DESCRIBED' })
        .expect(201);

      expect((await notifications(sellerToken)).titles).toContain('Dispute opened');
      const dashboard = await api()
        .get(url('/admin/dashboard'))
        .set(as(adminToken))
        .expect(200);
      expect(dashboard.body.data.openDisputeCount).toBeGreaterThan(0);
    });

    it('refuses buyers and sellers at every admin door', async () => {
      for (const token of [buyerToken, sellerToken]) {
        for (const path of ['/admin/me', '/admin/dashboard', '/admin/users', '/admin/staff']) {
          await api().get(url(path)).set(as(token)).expect(401);
        }
      }
      await api().get(url('/admin/users')).expect(401);
      await api()
        .post(url('/admin/auth/login'))
        .send({ email: `nobody-${run}@staff.test`, password })
        .expect(401);
    });

    it('removes a listing and tells its seller', async () => {
      const third = await createLiveListing('E2E belt');
      const found = await api()
        .get(url('/admin/listings?q=E2E belt&status=ACTIVE'))
        .set(as(adminToken))
        .expect(200);
      expect(found.body.data.map((l: { id: string }) => l.id)).toContain(third);

      await api()
        .patch(url(`/admin/listings/${third}/moderate`))
        .set(as(adminToken))
        .send({ status: 'REMOVED' })
        .expect(200);
      await api().get(url(`/listings/${third}`)).expect(404);
      expect((await notifications(sellerToken)).titles).toContain('Listing removed');
    });

    it('will not bring back a listing its seller deleted', async () => {
      const fourth = await createLiveListing('E2E hat');
      await api().delete(url(`/listings/${fourth}`)).set(as(sellerToken)).expect(204);
      const res = await api()
        .patch(url(`/admin/listings/${fourth}/moderate`))
        .set(as(adminToken))
        .send({ status: 'ACTIVE' })
        .expect(409);
      expect(res.body.error.errorCode).toBe('ADMIN_LISTING_NOT_MODERATABLE');
    });

    it('finds a user and suspends them, ending their session', async () => {
      const found = await api()
        .get(url(`/admin/users?q=97155${run}`))
        .set(as(adminToken))
        .expect(200);
      expect(found.body.data).toHaveLength(1);

      await api()
        .patch(url(`/admin/users/${found.body.data[0].id}/status`))
        .set(as(adminToken))
        .send({ status: 'SUSPENDED' })
        .expect(200);
      await api().get(url('/users/me')).set(as(buyerToken)).expect(401);
    });

  });

  describe('money, disputes and staff roles', () => {
    let buyer: string;
    let buyerId: string;
    let addressId: string;
    let supportToken: string;
    let supportId: string;
    let staffAdmin: string;
    let adminId: string;

    const wallet = () =>
      prisma.sellerWallet.findUniqueOrThrow({ where: { userId: sellerId } });
    const balance = async () => Number((await wallet()).balanceAed);
    const withdrawals = async () =>
      prisma.walletTransaction.findMany({
        where: { walletId: (await wallet()).id, type: 'WITHDRAWAL' },
        orderBy: { createdAt: 'desc' },
      });
    const credits = (id: string) =>
      prisma.walletTransaction.count({
        where: { type: 'SALE_CREDIT', referenceOrderId: id },
      });
    const status = async (id: string) =>
      (await prisma.order.findUniqueOrThrow({ where: { id } })).status;

    async function logIn(phone: string) {
      const res = await api()
        .post(url('/auth/login'))
        .send({ identifier: phone, password })
        .expect(200);
      return res.body.data.accessToken as string;
    }

    async function paidOrder(title: string) {
      const listing = await createLiveListing(title);
      const order = await api()
        .post(url('/orders'))
        .set(as(buyer))
        .send({ listingIds: [listing], addressId })
        .expect(201);
      const id = (order.body.data.orderId ?? order.body.data.id) as string;
      const session = sessions.get(`cs_test_${id}`)!;
      session.status = 'complete';
      session.paymentStatus = 'paid';
      await api().post(url(`/payments/orders/${id}/sync`)).set(as(buyer)).expect(200);
      return { id, listing };
    }

    const ship = (id: string) =>
      api()
        .patch(url(`/orders/${id}/ship`))
        .set(as(sellerToken))
        .send({ courierName: 'Aramex', trackingNumber: 'E2E456' })
        .expect(200);

    const dispute = (id: string) =>
      api()
        .post(url(`/orders/${id}/dispute`))
        .set(as(buyer))
        .send({ reason: 'ITEM_DAMAGED' })
        .expect(201);

    const resolve = (id: string, resolution: string, token = staffAdmin) =>
      api()
        .post(url(`/admin/orders/${id}/resolve-dispute`))
        .set(as(token))
        .send({ resolution, note: 'Checked the photos.' });

    beforeAll(async () => {
      const created = await signUp(`+97154${run}`, 'Money Buyer');
      buyer = created.token;
      buyerId = created.id;
      const address = await api()
        .post(url('/addresses'))
        .set(as(buyer))
        .send({ line1: '2 Test Street', city: 'Dubai', emirate: 'Dubai' })
        .expect(201);
      addressId = address.body.data.id;

      const admin = await makeStaff('head', 'Super Admin');
      adminId = admin.id;
      staffAdmin = admin.token;
      const support = await makeStaff('help', 'Support');
      supportId = support.id;
      supportToken = support.token;
    });

    beforeEach(() => {
      payoutMode = 'ok';
      refundMode = 'ok';
    });

    describe('staff and shop stay apart', () => {
      it('does not let a staff token or password into the shop', async () => {
        await api().get(url('/users/me')).set(as(staffAdmin)).expect(401);
        await api().get(url('/orders?role=buyer')).set(as(supportToken)).expect(401);
        await api()
          .post(url('/auth/login'))
          .send({ identifier: `head-${run}@staff.test`, password })
          .expect(401);
      });

      it('hides contact details from support, including in search', async () => {
        const mine = await api()
          .get(url('/admin/users?q=Money Buyer'))
          .set(as(supportToken))
          .expect(200);
        const row = mine.body.data.find((u: { id: string }) => u.id === buyerId);
        expect(row.phone).toContain('•');
        const byPhone = await api()
          .get(url(`/admin/users?q=97154${run}`))
          .set(as(supportToken))
          .expect(200);
        expect(byPhone.body.data).toHaveLength(0);
      });

      it('shows buyers and sellers separately, with their records', async () => {
        const sellers = await api()
          .get(url('/admin/users?kind=SELLERS&limit=50'))
          .set(as(staffAdmin))
          .expect(200);
        expect(sellers.body.meta.counts.ALL).toBeGreaterThan(0);
        const detail = await api()
          .get(url(`/admin/users/${sellerId}`))
          .set(as(staffAdmin))
          .expect(200);
        expect(detail.body.data.listings.length).toBeGreaterThan(0);
        expect(detail.body.data.wallet).not.toBeNull();
        const limited = await api()
          .get(url(`/admin/users/${sellerId}`))
          .set(as(supportToken))
          .expect(200);
        expect(limited.body.data.wallet).toBeNull();
      });

      it('keeps money, bans, staff and roles away from support', async () => {
        for (const path of [
          '/admin/finance/summary?from=2026-01-01&to=2026-12-31',
          '/admin/activity',
          '/admin/staff',
          '/admin/roles',
        ]) {
          await api().get(url(path)).set(as(supportToken)).expect(403);
        }
        await api()
          .patch(url(`/admin/users/${buyerId}/status`))
          .set(as(supportToken))
          .send({ status: 'BANNED' })
          .expect(403);
        const dashboard = await api()
          .get(url('/admin/dashboard'))
          .set(as(supportToken))
          .expect(200);
        expect(dashboard.body.data.gmvAed).toBeNull();
        expect(dashboard.body.data.salesByDay).toBeNull();
      });
    });

    describe('staff accounts and roles', () => {
      let roleId: string;
      let hireId: string;
      let hireToken: string;
      const email = `hire-${run}@staff.test`;

      const post = (path: string, body: object, token = staffAdmin) =>
        api().post(url(path)).set(as(token)).send(body);
      const patch = (path: string, body: object, token = staffAdmin) =>
        api().patch(url(path)).set(as(token)).send(body);

      it('creates a role from the permission list only', async () => {
        await post('/admin/roles', {
          name: `Bad ${run}`,
          permissions: ['everything:do'],
        }).expect(400);
        const res = await post('/admin/roles', {
          name: `Order desk ${run}`,
          permissions: ['orders:view'],
        }).expect(201);
        roleId = res.body.data.id;
        await post('/admin/roles', {
          name: `order DESK ${run}`,
          permissions: [],
        }).expect(409);
      });

      it('makes a new employee change the temporary password first', async () => {
        const created = await post('/admin/staff', {
          email,
          fullName: 'New Hire',
          roleId,
        }).expect(201);
        hireId = created.body.data.id;
        const temporary = created.body.data.temporaryPassword as string;
        hireToken = await staffLogin(email, temporary);

        const blocked = await api()
          .get(url('/admin/orders'))
          .set(as(hireToken))
          .expect(403);
        expect(blocked.body.error.errorCode).toBe('STAFF_PASSWORD_CHANGE_REQUIRED');

        const changed = await post(
          '/admin/auth/change-password',
          { currentPassword: temporary, newPassword: 'fresh-pass-42' },
          hireToken,
        ).expect(200);
        hireToken = changed.body.data.accessToken;
        await api().get(url('/admin/orders')).set(as(hireToken)).expect(200);
        await api().get(url('/admin/users')).set(as(hireToken)).expect(403);
      });

      it('applies a role change on the very next request', async () => {
        await patch(`/admin/roles/${roleId}`, {
          name: `Order desk ${run}`,
          permissions: ['customers:view'],
        }).expect(200);
        await api().get(url('/admin/users')).set(as(hireToken)).expect(200);
        await api().get(url('/admin/orders')).set(as(hireToken)).expect(403);
      });

      it('protects roles in use and the Super Admin role', async () => {
        await api().delete(url(`/admin/roles/${roleId}`)).set(as(staffAdmin)).expect(409);
        const system = await prisma.staffRole.findFirstOrThrow({ where: { isSystem: true } });
        await patch(`/admin/roles/${system.id}`, {
          name: 'Renamed',
          permissions: [],
        }).expect(409);
      });

      it('stops a Super Admin removing their own access', async () => {
        await patch(`/admin/staff/${adminId}/status`, { status: 'DEACTIVATED' }).expect(409);
        await patch(`/admin/staff/${adminId}`, { roleId }).expect(409);
      });

      it('signs out a deactivated employee at once', async () => {
        await patch(`/admin/staff/${hireId}/status`, { status: 'DEACTIVATED' }).expect(200);
        await api().get(url('/admin/me')).set(as(hireToken)).expect(401);
        await api()
          .post(url('/admin/auth/login'))
          .send({ email, password: 'fresh-pass-42' })
          .expect(403);
      });

      it('keeps the refresh cookie on the admin address only', async () => {
        const res = await api()
          .post(url('/admin/auth/login'))
          .send({ email: `help-${run}@staff.test`, password })
          .expect(200);
        const cookie = String(res.headers['set-cookie']);
        expect(cookie).toContain('repose_staff_rt=');
        expect(cookie).toContain('Path=/api/v1/admin/auth');
        expect(cookie).toContain('HttpOnly');
        expect(res.body.data.refreshToken).toBeUndefined();
        const refreshed = await api()
          .post(url('/admin/auth/refresh'))
          .set('Cookie', cookie.split(';')[0])
          .expect(200);
        expect(refreshed.body.data.staff.roleName).toBe('Support');
      });
    });

    describe('withdrawals', () => {
      beforeAll(async () => {
        await prisma.sellerWallet.update({
          where: { userId: sellerId },
          data: { balanceAed: 100, onboardingComplete: true },
        });
      });

      const withdraw = (amountAed: string) =>
        api().post(url('/wallet/withdraw')).set(as(sellerToken)).send({ amountAed });

      it('returns the money when the provider refuses', async () => {
        payoutMode = 'refuse';
        const res = await withdraw('40').expect(502);
        expect(res.body.error.errorCode).toBe('PAYMENT_REJECTED');
        expect(await balance()).toBe(100);
        expect((await withdrawals())[0].status).toBe('FAILED');
      });

      it('holds an unconfirmed withdrawal, then sends it once', async () => {
        payoutMode = 'lost';
        const res = await withdraw('30').expect((r) => {
          if (r.status >= 300) throw new Error(`status ${r.status}`);
        });
        expect(res.body.data.status).toBe('PENDING');
        expect(await balance()).toBe(70);

        payoutMode = 'ok';
        const before = transfers.size;
        await app.get(WalletService).reconcileWithdrawals(0);
        await app.get(WalletService).reconcileWithdrawals(0);
        expect(transfers.size).toBe(before + 1);
        expect((await withdrawals())[0].status).toBe('COMPLETED');
        expect(await balance()).toBe(70);
      });

      it('does not pay again when the money had already gone', async () => {
        payoutMode = 'sent-but-lost';
        await withdraw('20');
        const before = transfers.size;
        await app.get(WalletService).reconcileWithdrawals(0);
        expect(transfers.size).toBe(before);
        expect((await withdrawals())[0].status).toBe('COMPLETED');
        expect(await balance()).toBe(50);
      });
    });

    describe('crediting sellers', () => {
      it('retries a failed credit and credits only once', async () => {
        const { id } = await paidOrder('E2E retry bag');
        await ship(id);
        const failing = jest
          .spyOn(WalletService.prototype, 'creditPending')
          .mockRejectedValueOnce(new Error('database blip'));
        const res = await api()
          .patch(url(`/orders/${id}/confirm-receipt`))
          .set(as(buyer))
          .expect(200);
        expect(res.body.data.status).toBe('DELIVERED');
        expect(await credits(id)).toBe(0);
        failing.mockRestore();

        const orders = app.get(OrdersService);
        await Promise.all([orders.cronReleaseDelivered(), orders.cronReleaseDelivered()]);
        await orders.cronReleaseDelivered();
        expect(await status(id)).toBe('RELEASED');
        expect(await credits(id)).toBe(1);
      });
    });

    describe('a payment refunded outside the app', () => {
      it('is never paid out to the seller', async () => {
        const { id } = await paidOrder('E2E outside refund bag');
        await ship(id);
        await prisma.payment.update({
          where: { orderId: id },
          data: { status: 'REFUNDED' },
        });
        await api()
          .patch(url(`/orders/${id}/confirm-receipt`))
          .set(as(buyer))
          .expect(200);
        await app.get(OrdersService).cronReleaseDelivered();
        expect(await credits(id)).toBe(0);
        expect(await status(id)).toBe('DELIVERED');
      });
    });

    describe('disputes', () => {
      it('is closed to support staff', async () => {
        const { id } = await paidOrder('E2E locked bag');
        await dispute(id);
        await resolve(id, 'REFUND_BUYER', supportToken).expect(403);
        expect(await status(id)).toBe('DISPUTED');
      });

      it('refunds the buyer, leaving a shipped item off sale', async () => {
        const { id, listing } = await paidOrder('E2E refund bag');
        await ship(id);
        await dispute(id);
        const before = refunds.length;
        const res = await resolve(id, 'REFUND_BUYER').expect(200);
        expect(res.body.data.status).toBe('REFUNDED');
        expect(res.body.data.dispute.resolution).toBe('REFUND_BUYER');
        expect(refunds.length).toBe(before + 1);
        expect(await credits(id)).toBe(0);
        const item = await prisma.listing.findUniqueOrThrow({ where: { id: listing } });
        expect(item.status).toBe('SOLD');
        await resolve(id, 'PAY_SELLER').expect(409);
      });

      it('pays the seller, once', async () => {
        const { id } = await paidOrder('E2E pay bag');
        await dispute(id);
        const res = await resolve(id, 'PAY_SELLER').expect(200);
        expect(res.body.data.status).toBe('RELEASED');
        expect(res.body.data.sellerCreditedAed).toBe('90.00');
        await resolve(id, 'PAY_SELLER').expect(409);
        expect(await credits(id)).toBe(1);
      });

      it('keeps an unconfirmed refund from turning into a payment', async () => {
        const { id } = await paidOrder('E2E unsure bag');
        await dispute(id);
        refundMode = 'lost';
        await resolve(id, 'REFUND_BUYER').expect(502);
        const other = await resolve(id, 'PAY_SELLER').expect(409);
        expect(other.body.error.errorCode).toBe('DISPUTE_ALREADY_DECIDED');
        expect(await credits(id)).toBe(0);
        refundMode = 'ok';
        await resolve(id, 'REFUND_BUYER').expect(200);
      });

      it('allows another decision after a refused refund', async () => {
        const { id } = await paidOrder('E2E refused bag');
        await dispute(id);
        refundMode = 'refuse';
        await resolve(id, 'REFUND_BUYER').expect(502);
        await resolve(id, 'PAY_SELLER').expect(200);
      });

      it('never both refunds and pays when two decisions race', async () => {
        const { id } = await paidOrder('E2E race bag');
        await dispute(id);
        const before = refunds.length;
        const [a, b] = await Promise.all([
          resolve(id, 'REFUND_BUYER'),
          resolve(id, 'PAY_SELLER'),
        ]);
        expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
        expect(refunds.length - before + (await credits(id))).toBe(1);
      });
    });

    describe('reports and records', () => {
      const today = new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);

      it('totals and exports sales', async () => {
        const range = `from=${today}&to=${today}`;
        const summary = await api()
          .get(url(`/admin/finance/summary?${range}`))
          .set(as(staffAdmin))
          .expect(200);
        expect(Number(summary.body.data.commissionEarnedAed)).toBeGreaterThan(0);
        const file = await api()
          .get(url(`/admin/finance/export?${range}`))
          .set(as(staffAdmin))
          .expect(200);
        expect(file.body.data.csv).toContain('E2E pay bag');
        await api()
          .get(url('/admin/finance/summary?from=2026-12-31&to=2026-01-01'))
          .set(as(staffAdmin))
          .expect(422);
      });

      it('finds an order and shows its history', async () => {
        const list = await api()
          .get(url('/admin/orders?q=E2E pay bag'))
          .set(as(supportToken))
          .expect(200);
        const detail = await api()
          .get(url(`/admin/orders/${list.body.data[0].id}`))
          .set(as(supportToken))
          .expect(200);
        expect(detail.body.data.buyer.phone).toContain('•');
        expect(detail.body.data.delivery.line1).toBeNull();
        expect(detail.body.data.commissionAed).toBeNull();
        expect(detail.body.data.history.length).toBeGreaterThan(2);
      });

      it('records what staff did', async () => {
        const res = await api()
          .get(url('/admin/activity?limit=50'))
          .set(as(staffAdmin))
          .expect(200);
        const actions = res.body.data.map((a: { action: string }) => a.action);
        expect(actions).toEqual(
          expect.arrayContaining(['dispute.resolve', 'staff.create', 'role.create', 'report.export']),
        );
      });
    });
  });
});
