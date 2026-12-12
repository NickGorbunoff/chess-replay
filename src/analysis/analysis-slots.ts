import { Injectable } from '@nestjs/common';
import { PythonAnalyzer } from './python-analyzer.js';

@Injectable()
export class AnalysisSlots {
  private active = 0;

  constructor(private readonly analyzer: PythonAnalyzer) {}

  acquire(): (() => void) | undefined {
    if (this.active >= this.analyzer.config.concurrency) return undefined;
    this.active++;
    return () => {
      this.active--;
    };
  }
}
