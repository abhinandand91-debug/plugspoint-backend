import bcrypt from 'bcryptjs';
import { prisma } from './lib/prisma';

const EV_MODELS = [
  { id: 'tata_nexon_ev', brand: 'Tata', model: 'Nexon EV', variant: 'MR/LR', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.2, maxDCPowerKw: 50.0 },
  { id: 'tata_punch_ev', brand: 'Tata', model: 'Punch EV', variant: 'Standard/LR', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.2, maxDCPowerKw: 50.0 },
  { id: 'mg_zs_ev', brand: 'MG', model: 'ZS EV', variant: 'India', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.4, maxDCPowerKw: 50.0 },
  { id: 'mg_windsor_ev', brand: 'MG', model: 'Windsor EV', variant: 'India', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.4, maxDCPowerKw: 50.0 },
  { id: 'mahindra_xuv400', brand: 'Mahindra', model: 'XUV400 EV', variant: 'EC/EL', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.2, maxDCPowerKw: 50.0 },
  { id: 'hyundai_kona_ev', brand: 'Hyundai', model: 'Kona Electric', variant: 'India', connectors: ['Type2', 'CCS2'], maxACPowerKw: 7.2, maxDCPowerKw: 50.0 },
  { id: 'tesla_model_y_nacs', brand: 'Tesla', model: 'Model Y (NACS)', variant: 'Long Range', connectors: ['NACS'], maxACPowerKw: 11.5, maxDCPowerKw: 250.0 },
];

async function main() {
  console.log('Seeding...');

  // Wipe in FK-safe order.
  await prisma.walletTransaction.deleteMany();
  await prisma.payment.deleteMany();
  await prisma.deviceToken.deleteMany();
  await prisma.queue.deleteMany();
  await prisma.stationIntent.deleteMany();
  await prisma.booking.deleteMany();
  await prisma.eVProfile.deleteMany();
  await prisma.station.deleteMany();
  await prisma.eVModel.deleteMany();
  await prisma.driverProfile.deleteMany();
  await prisma.hostProfile.deleteMany();
  await prisma.user.deleteMany();

  const passwordHash = await bcrypt.hash('password', 10);

  const driverUser = await prisma.user.create({
    data: {
      email: 'driver@plugspoint.com',
      passwordHash,
      name: 'John Doe',
      role: 'DRIVER',
      driverProfile: { create: { vehiclePlate: 'MH-12-EV-2026', walletBalance: 500.0 } },
    },
  });

  const hostUser = await prisma.user.create({
    data: {
      email: 'host@plugspoint.com',
      passwordHash,
      name: 'Amit Sharma',
      role: 'HOST',
      hostProfile: { create: { rating: 4.9 } },
    },
  });

  // No public path creates an ADMIN account (POST /auth/register rejects
  // role: "ADMIN" on purpose), so the seed script is the only place one gets
  // created for local/fresh-database testing. For an existing database that
  // already has real data, don't re-run this whole seed script (it wipes
  // everything above) -- promote a user by hand instead, e.g. a one-off
  // `npx prisma studio` edit or a small standalone script that just does
  // prisma.user.update({ where: { email: '...' }, data: { role: 'ADMIN' } }).
  await prisma.user.create({
    data: {
      email: 'admin@plugspoint.com',
      passwordHash,
      name: 'PlugsPoint Admin',
      role: 'ADMIN',
    },
  });

  const hostProfile = await prisma.hostProfile.findUniqueOrThrow({ where: { userId: hostUser.id } });

  await prisma.station.createMany({
    data: [
      {
        hostId: hostProfile.id,
        stationName: 'Deccan Gymkhana Green Station',
        address: 'Block 4, Deccan Road, Pune, Maharashtra 411004',
        pricePerKwh: 18.5,
        isAvailable: true,
        chargerType: 'DC Fast (CCS2)',
        powerKw: 50.0,
        latitude: 18.5204,
        longitude: 73.8567,
        imageUrl: 'https://images.unsplash.com/photo-1563720223185-11003d516935?w=500',
      },
      {
        hostId: hostProfile.id,
        stationName: 'Koregaon Park Residential Charger',
        address: 'Lane 5, Koregaon Park, Pune, Maharashtra 411001',
        pricePerKwh: 22.0,
        isAvailable: true,
        chargerType: 'AC Type 2',
        powerKw: 11.0,
        latitude: 18.5362,
        longitude: 73.893,
      },
      {
        hostId: hostProfile.id,
        stationName: 'Baner Fast Charge',
        address: 'Baner Road, Pune, Maharashtra 411045',
        pricePerKwh: 15.0,
        isAvailable: true,
        chargerType: 'Type 2',
        powerKw: 25.0,
        latitude: 18.559,
        longitude: 73.7868,
      },
    ],
  });

  for (const m of EV_MODELS) {
    await prisma.eVModel.create({
      data: { ...m, connectors: JSON.stringify(m.connectors) },
    });
  }

  console.log('Seed complete.');
  console.log('Test driver login: driver@plugspoint.com / password');
  console.log('Test host login:   host@plugspoint.com / password');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
