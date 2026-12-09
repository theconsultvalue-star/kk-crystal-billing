const test = require('node:test');
const assert = require('node:assert/strict');
const x = require('../expenses');

const GPAY = `Paid to
Ramesh Fuel Station HPCL
₹1,500
Completed
12 Nov 2026, 9:41 am
UPI transaction ID
431298765432
To: RAMESH FUEL STATION
From: ASHA VERMA (HDFC Bank)`;

const RESTAURANT = `SAGAR RATNA
Shop 4, MG Road, Pune
GSTIN: 27AABCS1234F1Z5
TAX INVOICE
Date: 05/11/2026  Time 13:20
Veg Thali 2 x 250 500.00
Sub Total 500.00
CGST 2.5% 12.50
SGST 2.5% 12.50
Grand Total 525.00
Thank you visit again`;

const UBER = `Uber
Thanks for riding, Asha
November 3, 2026
Total ₹ 346.20
Trip fare 310.00
Booking fee 36.20`;

test('reads a UPI payment screenshot', () => {
  assert.equal(x.extractAmount(GPAY), 1500);
  assert.equal(x.extractDate(GPAY), '2026-11-12');
  assert.equal(x.extractMerchant(GPAY), 'Ramesh Fuel Station HPCL');
  assert.equal(x.extractUpiRef(GPAY), '431298765432');
  assert.equal(x.analyse(GPAY).category, 'fuel');
});

test('reads a restaurant bill (grand total, GSTIN, day-first date)', () => {
  assert.equal(x.extractAmount(RESTAURANT), 525);
  assert.equal(x.extractDate(RESTAURANT), '2026-11-05');
  assert.equal(x.extractGstin(RESTAURANT), '27AABCS1234F1Z5');
  assert.equal(x.extractMerchant(RESTAURANT), 'SAGAR RATNA');
});

test('reads a cab receipt', () => {
  const a = x.analyse(UBER);
  assert.equal(a.amount, 346.2);
  assert.equal(a.date, '2026-11-03');
  assert.equal(a.category, 'local_conveyance');
  assert.equal(a.source, 'rules');
});

test('learns a merchant once approved, incl. purpose and corrections', () => {
  // Unknown restaurant: rules say food, but HR says it was a client meeting.
  let memory = [];
  const first = x.analyse(RESTAURANT, memory, 'emp1');
  assert.equal(first.category, 'food');
  memory = x.learn(memory, { ...first, employeeId: 'emp1', category: 'client_entertainment', purpose: 'Lunch with ABC Ltd', ocrText: RESTAURANT });
  // Next month, a new bill from the same place:
  const next = x.analyse(RESTAURANT.replace('05/11/2026', '07/12/2026').replace('525.00', '840.00'), memory, 'emp1');
  assert.equal(next.category, 'client_entertainment');
  assert.equal(next.purpose, 'Lunch with ABC Ltd');
  assert.equal(next.source, 'learned');
  assert.equal(next.confidence, 'high');
  assert.equal(next.date, '2026-12-07');
});

test('recognises a similar screenshot even when the merchant line is unreadable', () => {
  let memory = x.learn([], { merchant: 'Airtel Postpaid', merchantKey: x.merchantKey('Airtel Postpaid'), category: 'mobile_internet', purpose: 'Office mobile bill', employeeId: 'e1',
    ocrText: 'Airtel Postpaid\nBill payment for mobile number\nBilling period October\nPlan Infinity 499\nAmount 589.82' });
  const garbled = '#### ~~\nBill payment for mobile number\nBilling period November\nPlan Infinity 499\nAmount 589.82';
  const a = x.analyse(garbled, memory, 'e1');
  assert.equal(a.category, 'mobile_internet');
  assert.equal(a.source, 'learned');
});

test('merchant key ignores Pvt Ltd etc.', () => {
  assert.equal(x.merchantKey('Uber India Systems Pvt. Ltd.'), 'uber');
  assert.equal(x.merchantKey('UBER'), 'uber');
});
