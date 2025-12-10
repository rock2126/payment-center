/**
 * LiFi SDK Configuration for Backend
 * Centralized configuration for all LiFi integrators
 */

// LiFi integrator configurations - rotate between multiple accounts
export const LIFI_INTEGRATORS = [
  { name: 'm1', apiKey: '0c0399a9-61bb-401b-9ccd-88de4b22e9c0.fd2cc714-1e85-438e-98d6-91e7a044b226' },
  { name: 'm2', apiKey: 'c3aef4e7-967b-42d8-b773-9395dbf0ac11.b2b1e2c0-1d97-471c-9278-b91040dc8de0' },
  { name: 'm3', apiKey: '4d465dea-3554-4f85-9a3e-4442388ab3bf.b45ef6e7-f8c2-472a-b058-602e7ed57567' },
  { name: 'm4', apiKey: '15d1648e-cc90-4426-b723-b17fbacfbf82.48e55d69-f8b0-4607-af61-1593ebd71bd8' },
  { name: 'm5', apiKey: 'f33beff2-ae5d-4b11-8680-4566e30b0584.bf2c6fa7-ac5f-4e5f-8e60-263793c02c45' },
  { name: 'm6', apiKey: '45a577f4-117f-4f6d-805b-c3a49de5fbe1.6d724b10-c870-49f5-99df-0531a871413a' },
  { name: 'm7', apiKey: '40a80666-eff9-4828-ab32-27fa5e22ac9f.e1a6bd9b-8363-4649-8ca6-08f4405ac708' },
  { name: 'm8', apiKey: '39c55617-f1b9-4251-bc51-8e011aa10276.b0c267e1-eb26-43e1-890a-2b87ce06fc64' },
  { name: 'm9', apiKey: 'e52b6e9d-f12a-42b3-8104-b2ae9a3a35bb.0c7750c4-c24e-4de6-85db-708c4d373b1e' },
  { name: 'm10', apiKey: 'e2db5dfe-2693-4c91-9375-ef691bd8c79f.38fe301e-9ef5-489a-8dd2-6e5a15e528cd' },
];

// Rotate integrator based on timestamp to distribute requests
export const getIntegrator = (): { name: string; apiKey: string } => {
  const index = Math.floor(Date.now() / 60000) % LIFI_INTEGRATORS.length; // Rotate every minute
  return LIFI_INTEGRATORS[index]!; // Safe: modulo ensures valid index
};

// LiFi configuration defaults
export const LIFI_CONFIG = {
  fee: 0.0025, // 0.25% integrator fee
  slippage: 0.03, // 3% slippage tolerance
  order: 'FASTEST' as const, // Route ordering preference
};
