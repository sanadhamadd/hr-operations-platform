/*
 * Loaded with node --import by `npm run auth:provision`, before the command's own imports resolve,
 * so the provisioner's extensionless imports load under plain Node.
 */
import { resolveExtensionlessImports } from "./loader.ts";

resolveExtensionlessImports();

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
