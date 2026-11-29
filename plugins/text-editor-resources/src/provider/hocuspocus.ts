//
// Copyright © 2023, 2024 Hardcore Engineering Inc.
//
// Licensed under the Eclipse Public License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License. You may
// obtain a copy of the License at https://www.eclipse.org/legal/epl-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
//
// See the License for the specific language governing permissions and
// limitations under the License.
//
import { type Blob, type Ref } from '@hcengineering/core'
import { HocuspocusProvider, type HocuspocusProviderConfiguration } from '@hocuspocus/provider'
import { type Provider } from './types'

export type HocuspocusCollabProviderConfiguration = HocuspocusProviderConfiguration &
Required<Pick<HocuspocusProviderConfiguration, 'token'>> &
Omit<HocuspocusProviderConfiguration, 'parameters'> & {
  parameters: HocuspocusCollabProviderURLParameters
}

export interface HocuspocusCollabProviderURLParameters {
  content: Ref<Blob> | null
}

export class HocuspocusCollabProvider extends HocuspocusProvider implements Provider {
  readonly loaded: Promise<void>
  private readonly ownsWebsocket: boolean

  constructor (configuration: HocuspocusCollabProviderConfiguration) {
    const parameters: Record<string, any> = {}

    const content = configuration.parameters?.content
    if (content !== null && content !== undefined && content !== '') {
      parameters.content = content
    }

    const hocuspocusConfig: HocuspocusProviderConfiguration = {
      ...configuration,
      parameters
    }
    super(hocuspocusConfig)
    this.ownsWebsocket = configuration.websocketProvider === undefined

    this.loaded = new Promise((resolve) => {
      this.on('synced', resolve)
    })
  }

  async flush (timeoutMs = 5000): Promise<void> {
    if (this.unsyncedChanges === 0) return
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.off('unsyncedChanges', onChange)
        resolve()
      }
      const onChange = (): void => {
        if (this.unsyncedChanges === 0) done()
      }
      const timer = setTimeout(done, timeoutMs)
      this.on('unsyncedChanges', onChange)
      onChange()
    })
  }

  destroy (): void {
    super.destroy()
    if (this.ownsWebsocket) {
      // Disconnect alone leaves the connection checker and pending retries alive.
      this.configuration.websocketProvider.destroy()
    }
  }
}
