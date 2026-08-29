import { HeadContent, Outlet, Scripts, createRootRoute } from '@tanstack/react-router'
import { Toasty } from '@cloudflare/kumo'
import { appToast } from '../lib/toast'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{
				charSet: 'utf-8',
			},
			{
				name: 'viewport',
				content: 'width=device-width, initial-scale=1',
			},
			{
				title: 'Docflare',
			},
		],
		links: [
			{
				rel: 'stylesheet',
				href: appCss,
			},
		],
	}),
	shellComponent: RootDocument,
	component: RootLayout,
})

function RootLayout() {
	return (
		<Toasty toastManager={appToast}>
			<Outlet />
		</Toasty>
	)
}

function RootDocument({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body className="bg-white text-zinc-900 font-sans antialiased">
				{children}
				<Scripts />
			</body>
		</html>
	)
}
