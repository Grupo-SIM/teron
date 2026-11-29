<!--
// Copyright © 2022 Hardcore Engineering Inc.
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
-->
<script lang="ts">
  import { getCurrentEmployee } from '@hcengineering/contact'
  import { IntlString, Asset } from '@hcengineering/platform'
  import tracker from '../../plugin'
  import IssuesView from '../issues/IssuesView.svelte'

  export let config: [string, IntlString, object][] = []
  export let icon: Asset | undefined = undefined

  const me = getCurrentEmployee()
  // Plain indexed array match: `$or`/`$exists` queries are re-evaluated by the live query on every
  // update (rename, comment, extra assignee) and dropped the issue, besides being slow to resolve.
  const query = { assignees: me }
</script>

<IssuesView {query} space={undefined} {icon} title={tracker.string.MyIssues} />
