import type { FormDefinition } from "./fields";

/*
 * The three sample forms, defined in code and written to the database only by the publisher. All
 * their content is synthetic.
 */

const noSensitiveDetail =
  "Please don't include medical or other sensitive details: they aren't needed for this request.";

export const leaveRequest: FormDefinition = {
  slug: "leave-request",
  title: "Leave request",
  description:
    "Ask for time away from work. Your manager decides first, then HR. Leave balances aren't tracked here.",
  audiences: ["all"],
  chain: ["manager", "hr"],
  fields: [
    {
      key: "leaveType",
      label: "Type of leave",
      type: "choice",
      required: true,
      options: [
        { value: "annual", label: "Annual leave" },
        { value: "unpaid", label: "Unpaid leave" },
        { value: "compassionate", label: "Compassionate leave" },
        { value: "other", label: "Other" },
      ],
    },
    {
      key: "dates",
      label: "First and last day away",
      help: "Both days are included. Days are counted in UTC.",
      type: "dateRange",
      required: true,
      minDaysAhead: 1,
      maxDaysAhead: 365,
      maxSpanDays: 30,
    },
    {
      key: "note",
      label: "Anything your manager should know",
      help: noSensitiveDetail,
      type: "longText",
      required: false,
      maxLength: 500,
    },
  ],
};

export const equipmentRequest: FormDefinition = {
  slug: "equipment-request",
  title: "Equipment request",
  description: "Ask for equipment you need for your work. Your manager decides first, then HR.",
  audiences: ["all"],
  chain: ["manager", "hr"],
  fields: [
    {
      key: "item",
      label: "What you need",
      type: "choice",
      required: true,
      options: [
        { value: "laptop", label: "Laptop" },
        { value: "monitor", label: "Monitor" },
        { value: "keyboardMouse", label: "Keyboard and mouse" },
        { value: "headset", label: "Headset" },
        { value: "other", label: "Something else" },
      ],
    },
    {
      key: "quantity",
      label: "How many",
      type: "integer",
      required: true,
      min: 1,
      max: 5,
    },
    {
      key: "reason",
      label: "What it's for",
      help: noSensitiveDetail,
      type: "longText",
      required: true,
      maxLength: 1_000,
    },
    {
      key: "neededBy",
      label: "Needed by",
      type: "date",
      required: false,
      minDaysAhead: 3,
      maxDaysAhead: 180,
    },
  ],
};

export const addressChange: FormDefinition = {
  slug: "address-change",
  title: "Change of home address",
  description:
    "Tell HR your new home address. HR updates your record on the People page once it's approved. This is a demonstration: please use a made-up address, not your real one.",
  audiences: ["all"],
  chain: ["hr"],
  fields: [
    {
      key: "line1",
      label: "Address line 1",
      help: "Use a made-up address: this is a demonstration, and no real address is needed.",
      type: "text",
      required: true,
      maxLength: 200,
    },
    { key: "line2", label: "Address line 2", type: "text", required: false, maxLength: 200 },
    { key: "city", label: "City", type: "text", required: true, maxLength: 100 },
    { key: "postcode", label: "Postcode", type: "text", required: true, maxLength: 20 },
    { key: "country", label: "Country", type: "text", required: true, maxLength: 60 },
    {
      key: "effectiveFrom",
      label: "Living there from",
      type: "date",
      required: true,
      minDaysAhead: -30,
      maxDaysAhead: 90,
    },
    {
      key: "confirmed",
      label: "This is my home address",
      type: "checkbox",
      required: true,
    },
  ],
};

export const sampleForms: readonly FormDefinition[] = [
  leaveRequest,
  equipmentRequest,
  addressChange,
];

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
