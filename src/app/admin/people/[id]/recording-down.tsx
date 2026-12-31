/**
 * HR's notice that this opening of the record wasn't written to the access log. The record still
 * shows, since it holds no private content; the line logged on the server says the same.
 */
export function RecordingDown({ shown }: { shown: boolean }) {
  if (!shown) return null;
  return (
    <p role="alert">
      Access recording is down. This opening of the record was not logged; tell whoever runs the
      platform.
    </p>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
