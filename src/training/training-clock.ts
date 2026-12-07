import { Injectable } from '@nestjs/common';

@Injectable()
export class TrainingClock {
  now(): Date {
    return new Date();
  }
}
