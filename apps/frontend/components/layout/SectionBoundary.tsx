'use client'

// One part of a page that failed to render shows an inline error card in its place; the rest of the page keeps
// working. Without it, one endpoint answering in an unexpected shape takes the whole page to the error screen.
// The card says which part failed in plain words and offers to try that part again; never the error's own text.

import { Component, type ReactNode } from 'react'
import { ErrorNotice } from './ErrorNotice'

export const sectionErrorText = (what: string) => `The ${what} could not be shown. The rest of the page still works.`

export class SectionBoundary extends Component<{ what: string; children?: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }

  componentDidCatch(error: unknown): void {
    // For the browser console only; the page shows a sentence.
    console.error(`[${this.props.what}]`, error)
  }

  retry = () => this.setState({ failed: false })

  render() {
    if (!this.state.failed) return this.props.children ?? null
    return (
      <div className="mb-3" data-section-error={this.props.what}>
        <ErrorNotice message={sectionErrorText(this.props.what)}>
          <button type="button" onClick={this.retry} style={{ background: 'none', border: 0, padding: 0, color: 'var(--accent)', cursor: 'pointer', textDecoration: 'underline' }}>Try again</button>
        </ErrorNotice>
      </div>
    )
  }
}
