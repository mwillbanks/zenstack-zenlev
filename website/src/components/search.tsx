'use client'

import { useStaticSearch } from 'fumadocs-core/search/client/orama-static'
import { create } from 'zbsearch'
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from 'fumadocs-ui/components/dialog/search'

const searchEndpoint = `${import.meta.env.BASE_URL}api/search`

function initDB() {
  return create({
    language: 'english',
    schema: { _: 'string' },
  })
}

export default function StaticSearchDialog(props: SharedProps) {
  const search = useStaticSearch({ from: searchEndpoint, initDB })

  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
      </SearchDialogContent>
    </SearchDialog>
  )
}
